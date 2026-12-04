import { plannedParameters, parametersMatch } from './parameters.js';
import { gatedCompare, workloadChange } from './workload.js';
import { record, text } from './store.js';
import { controlSkipped, isAppendedUnpaired, isReusedGroup, pairedGroups, pairedRuns } from './groups.js';
import { executionVersion } from './versions.js';
import type { Data, Experiment } from './types.js';

export interface Tier {
  id: string; label: string; requireControl: boolean; seedPolicy: 'fresh' | 'fixed'; requireCycleVars: boolean;
  resourceVars?: string[];
  promoteFrom?: string; promotion?: { verdicts: string[]; minCycles: number; sameScenario?: boolean };
}
const positiveVerdicts = ['keep', 'tune', 'baseline'];
export function validateTiers(value: unknown): string | null {
  if (!Array.isArray(value) || !value.length || value.length > 12) return 'tiers must contain 1–12 ordered levels';
  const seen = new Set<string>();
  for (const [i, t] of value.entries()) {
    if (!record(t) || !text(t.id) || !/^[a-zA-Z0-9_-]+$/.test(t.id) || seen.has(t.id) || !text(t.label)
      || typeof t.requireControl !== 'boolean' || typeof t.requireCycleVars !== 'boolean' || !['fresh','fixed'].includes(t.seedPolicy)) return 'Each tier needs a unique id, label, requireControl, seedPolicy (fresh/fixed), and requireCycleVars';
    if (i === 0 ? t.promoteFrom !== undefined : !seen.has(t.promoteFrom)) return 'Each higher tier must reference an earlier promoteFrom tier';
    if (t.promotion !== undefined && (!record(t.promotion) || !Array.isArray(t.promotion.verdicts) || !t.promotion.verdicts.length || t.promotion.verdicts.some((v: unknown) => !positiveVerdicts.includes(String(v))) || !Number.isInteger(t.promotion.minCycles) || t.promotion.minCycles < 1 || t.promotion.minCycles > 20 || t.promotion.sameScenario !== undefined && typeof t.promotion.sameScenario !== 'boolean')) return 'promotion requires positive verdicts and minCycles (1–20), with optional sameScenario';
    if (t.resourceVars !== undefined && (!Array.isArray(t.resourceVars) || t.resourceVars.length > 32 || t.resourceVars.some((k: unknown) => !text(k) || ['seed', 'tier', 'reservedSeeds', 'pairedPlan'].includes(String(k))) || new Set(t.resourceVars).size !== t.resourceVars.length)) return 'resourceVars must be distinct resource/topology parameter names (not executor protocol fields)';
    if (t.promoteFrom && !same([...(t.resourceVars || [])].sort(), [...(value.find((p: Data) => p.id === t.promoteFrom).resourceVars || [])].sort())) return 'Linked tiers must declare the same resourceVars classification';
    seen.add(t.id);
  }
  const top = value.at(-1);
  if (!top.requireControl || top.seedPolicy !== 'fresh') return 'The adoption tier must require control and fresh seeds';
  return null;
}

// Legacy rules are projected, never migrated into stored historical records.
export function tiersOf(d: Experiment): Tier[] {
  return d.policy.tiers || [
    { id: 'explore', label: '探索', requireControl: false, seedPolicy: 'fresh', requireCycleVars: !!d.policy.requireCycleVars },
    { id: 'confirm', label: '确认', requireControl: true, seedPolicy: 'fresh', requireCycleVars: !!d.policy.requireCycleVars },
  ];
}
export function tierOf(d: Experiment, plan: Data): Tier | undefined {
  const tiers = tiersOf(d);
  return tiers.find((t) => t.id === (plan.tier || (d.policy.tiers ? tiers[0].id : 'confirm')));
}
export function screeningRound(round: Data): boolean {
  return round.plan.tierRule ? !round.plan.tierRule.adoption : round.plan.tier === 'explore';
}
const canonical = (v: any): string => Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : record(v) ? `{${Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')}}` : JSON.stringify(v);
const same = (a: unknown,b: unknown) => canonical(a) === canonical(b);

// At conclusion actualRuns is mandatory at the call site: compare both runs'
// fingerprints, never reconstruct the new execution from an older config base.
function sameParameters(d: Experiment, plan: Data, group: Data, round: Data, old: Data, actualRuns?: Data[]): boolean {
  const version = d.versions.find((v: Data) => v.id === (group.version || d.objective.currentVersion));
  if (!version) return false;
  let expected = plannedParameters(executionVersion(version), group, { ...plan, tierRule: tierOf(d, plan) });
  const actual = actualRuns?.filter((run: Data) => run.group === group.id);
  if (actual && (!actual.length || actual.some((run: Data) => !run.parameters))) return false;
  if (expected.effective === undefined && actual) {
    const effective = actual[0].parameters.effective;
    if (typeof effective === 'string' && actual.every((run: Data) => run.parameters.effective === effective)) {
      expected = { ...expected, effective };
    }
  }
  return round.runs.filter((run: Data) => run.group === old.id).every((run: Data) => actual
    ? actual.every((now: Data) => parametersMatch(run.parameters, expected, now.parameters))
    : parametersMatch(run.parameters, expected));
}

export function sliceGuardsPass(metrics: Data, round: Data, scopedRuns?: Data[]): boolean {
  return (metrics.slices || []).every((spec: Data) => {
    const guards = spec.stats.filter((s: Data) => typeof s.threshold === 'number');
    if (!guards.length) return true;
    // Every observed workload level must be measured in every arm/seed. A missing
    // required table or value is not a pass, even if other rows have good averages.
    const runs = scopedRuns ?? pairedRuns(round);
    const levels = new Set(runs.flatMap((run: Data) => (run.slices?.[spec.id] || []).map((row: Data) => String(row.at))));
    return levels.size > 0 && runs.every((run: Data) => [...levels].every(at => {
      const row = run.slices?.[spec.id]?.find((row: Data) => String(row.at) === at);
      return row && row.pass !== false && guards.every((s: Data) => {
        const value = row.values?.[s.id];
        return typeof value === 'number' && Number.isFinite(value) && (s.dir === 'up' ? value >= s.threshold : value <= s.threshold);
      });
    }));
  });
}

export function tierEvidence(d: Experiment, plan: Data, sourceTier: string, rule: Tier['promotion'] = { verdicts: ['keep','tune','baseline'], minCycles: 1 }, actualRuns?: Data[]): number[] {
  const currentRule = tiersOf(d).find((t) => t.id === sourceTier);
  const ruleIdentity = (t: Data) => ({ id: t.id, requireControl: t.requireControl, seedPolicy: t.seedPolicy,
    requireCycleVars: t.requireCycleVars, resourceVars: [...(t.resourceVars || [])].sort(), promoteFrom: t.promoteFrom,
    promotion: t.promoteFrom ? t.promotion || { verdicts: positiveVerdicts, minCycles: 1 } : undefined });
  const targets = plan.groups.filter((g: Data) => !g.control && g.id !== 'control' && g.role !== 'baseline');
  if (!targets.length) return [];
  return d.rounds.filter((r: Data) => {
    if (!currentRule || !r.plan.tierRule || !same(ruleIdentity(r.plan.tierRule), ruleIdentity({ ...currentRule, requireCycleVars: !!d.policy.requireCycleVars || currentRule.requireCycleVars }))) return false;
    if (r.tier !== sourceTier || r.state !== 'done' || r.aborted || !r.report || r.report.disposition === 'dead_end' || !rule.verdicts.includes(r.report.verdict)) return false;
    if (!plan.hypothesisIds?.length || !plan.hypothesisIds.every((id: string) => r.hypothesisIds?.includes(id))) return false;
    if (rule.sameScenario !== false && r.scenario !== plan.scenario) return false;
    const metrics = r.metrics || d.metricHistory?.find((m: Data) => m.version === r.metricVersion);
    if (!metrics || !same({version:metrics.version,items:metrics.items,slices:metrics.slices}, {version:d.metrics.version,items:d.metrics.items,slices:d.metrics.slices})) return false;
    const groups = pairedGroups(r), runs = pairedRuns(r);
    if (controlSkipped(r) || !r.plan.seeds?.length || !groups.length || !runs.length || runs.some((run: Data) => run.error || run.state !== 'done' || run.evidence !== true)) return false;
    const guards = metrics.items.filter((m: Data) => m.guard);
    if (runs.some((run: Data) => guards.some((m: Data) => {
      const value = run.metrics?.[m.id];
      return typeof value !== 'number' || !Number.isFinite(value) || (m.dir === 'up' ? value < m.threshold : value > m.threshold);
    }))) return false;
    if (!groups.every((g: Data) => r.plan.seeds.every((seed: number) => runs.some((run: Data) => run.group === g.id && run.seed === seed && run.state === 'done' && run.evidence === true)))) return false;
    if (!sliceGuardsPass(metrics, r, runs)) return false;
    const candidates = groups.filter((g: Data) => !g.control && g.id !== 'control' && g.role !== 'baseline' && !isReusedGroup(g) && !isAppendedUnpaired(r, g));
    const hasQuestions = Array.isArray(r.plan?.questions) && r.plan.questions.length > 0;
    const hasControl = groups.some((g: Data) => g.control || g.id === 'control');
    // A whole-cycle verdict only identifies an arm in a single-arm screen. With
    // questions or control, use the plugin's per-arm criterion; never borrow a control or peer's win.
    const gated = gatedCompare(r);
    const qualified = candidates.filter((g: Data) => hasQuestions
      ? gated?.evidence?.some((e: Data) => e.group === g.id && e.eligible === true && e.beats === true && !e.crossCycleReference)
      : hasControl
        ? gated?.groups?.some((c: Data) => c.group === g.id && c.eligible === true && c.beatsControl === true)
        : candidates.length === 1 && r.plan.tierRule.requireControl === false);
    const targetRound = actualRuns
      ? { plan, runs: actualRuns.map((run: Data) => ({ ...run, state: run.state ?? 'done', error: run.error ?? null })) }
      : { plan };
    return targets.every((g: Data) => qualified.some((old: Data) =>
      old.version === (g.version || d.objective.currentVersion) && sameParameters(d, plan, g, r, old, actualRuns)
      // Parameter fingerprints do not include the test set or spec: a win on one workload never opens a tier on another.
      && !workloadChange(r, old, targetRound, g, d)));
  }).map((r: Data) => r.n);
}

export function tierBlocker(d: Experiment, plan: Data, tier: Tier): string | null {
  if (!tier.promoteFrom) return null;
  const needed = tier.promotion?.minCycles || 1;
  const found = tierEvidence(d, plan, tier.promoteFrom, tier.promotion);
  return found.length >= needed ? null : `${tier.promoteFrom} → ${tier.id}: ${found.length}/${needed}`;
}
