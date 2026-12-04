import { activeRuns, controlSkipped, isAppendedUnpaired, isReusedGroup, pairedGroups, pairedRuns } from './groups.js';
import { gatedCompare, referenceOf, workloadChange, workloadMismatch } from './workload.js';
import { fingerprint, plannedParameters, parametersMatch, resourceKeys, scientific } from './parameters.js';
import { record } from './store.js';
import { executionVersion, readVersionConfigSync } from './versions.js';
import type { Data, Experiment } from './types.js';

export interface ManualAdoption {
  vars: Data;
  executionRevision: number;
  source: { version: string; cycle: number; group: string; evidence: 'plan' | 'parameters'; questionId?: string; reference?: string };
}

// Human adoption identifies a measured arm, not just a code version. In particular,
// two non-control arms of the same version cannot share a whole-cycle keep verdict.
export function manualPromotionEvidence(d: Experiment, versionId: string, cycle?: number, groupId?: string, questionId?: string): ManualAdoption | null {
  const version = d.versions.find((v: Data) => v.id === versionId);
  if (!version) return null;
  const candidates = (r: Data): Data[] => pairedGroups(r).filter((g: Data) => !g.control && g.id !== 'control' && g.role !== 'baseline');
  const rounds = d.rounds.filter((r: Data) => candidates(r).some((g: Data) => g.version === versionId)).sort((a: Data,b: Data) => a.n-b.n);
  const round = cycle === undefined ? rounds.at(-1) : rounds.find((r: Data) => r.n === cycle);
  if (!round || controlSkipped(round)) return null;
  const arms = candidates(round);
  const hasQuestions = Array.isArray(round.plan?.questions) && round.plan.questions.length > 0;
  const versionArms = arms.filter((g: Data) => g.version === versionId);
  const group = groupId === undefined
    ? (hasQuestions ? (versionArms.length === 1 ? versionArms[0] : undefined) : (arms.length === 1 ? arms[0] : undefined))
    : arms.find((g: Data) => g.id === groupId);
  if (!group || group.version !== versionId || isReusedGroup(group) || isAppendedUnpaired(round, group)) return null;
  const gated = gatedCompare(round);
  let matchedEv: Data | undefined;
  if (hasQuestions) {
    const winning = (gated?.evidence || []).filter((e: Data) =>
      e.group === group.id && e.eligible === true && e.beats === true && !e.crossCycleReference
      && (questionId === undefined || e.questionId === questionId));
    if (!winning.length) return null;
    if (questionId === undefined && winning.length > 1) return null;
    matchedEv = winning[0];
  }
  // Adopting a version from an older cycle requires re-checking against the current version (DESIGN §0.3 第 6 条).
  const ref = matchedEv?.reference
    ? (round.plan?.groups || []).find((g: Data) => g.id === matchedEv.reference)
    : referenceOf(round);
  const currentVersion = d.objective?.currentVersion;
  if (currentVersion && ref?.version && ref.version !== currentVersion) return null;
  // A single arm has no per-arm verdict, so the workload is checked here for every arm, not only through the stored comparison.
  if (workloadMismatch(round, group, ref)) return null;
  const veto = rounds.filter((r: Data) => r.report?.disposition === 'dead_end' || ['rollback','sunset'].includes(r.report?.verdict)).at(-1)?.n ?? -1;
  if (round.n <= veto || round.state !== 'done' || round.aborted || round.report?.verdict !== 'keep' || !round.plan.seeds?.length) return null;
  if (!hasQuestions && arms.length !== 1 && !gated?.groups?.some((c: Data) => c.group === group.id && c.eligible === true && c.beatsControl === true)) return null;
  const measured = pairedRuns(round);
  if (!measured.length || measured.some((run: Data) => run.error || run.state !== 'done' || run.evidence !== true)) return null;
  if (!pairedGroups(round).every((g: Data) => round.plan.seeds.every((seed: number) => measured.some((run: Data) => run.group === g.id && run.seed === seed)))) return null;
  const runs = measured.filter((run: Data) => run.group === group.id);
  const metrics = round.metrics || d.metricHistory?.find((m: Data) => m.version === round.metricVersion) || (!round.metricVersion || round.metricVersion === d.metrics.version ? d.metrics : undefined);
  if (!metrics) return null;
  const guards = metrics.items.filter((m: Data) => m.guard);
  if (runs.some((run: Data) => guards.some((m: Data) => {
    const value = run.metrics?.[m.id];
    return typeof value !== 'number' || !Number.isFinite(value) || typeof m.threshold !== 'number' || (m.dir === 'up' ? value < m.threshold : value > m.threshold);
  }))) return null;
  const baseVars = adoptedVars(version, group);
  // A one-cycle override must not silently replace the treatment being adopted.
  if (Object.entries(round.plan.cycleVars || {}).some(([key,value]) => key in baseVars && fingerprint(value) !== fingerprint(baseVars[key]))) return null;
  const vars = adoptedVars(version, group, round, hasQuestions);
  const executionRevision = round.executionRevisions?.[versionId] ?? 0;
  const expected = plannedParameters({ ...executionVersion(version, executionRevision), vars }, { ...group, vars: {} }, round.plan);
  if (runs.some((run: Data) => run.parameters !== undefined && !parametersMatch(run.parameters, expected))) return null;
  return { vars, executionRevision, source: { version: versionId, cycle: round.n, group: group.id,
    evidence: runs.every((run: Data) => run.parameters !== undefined) ? 'parameters' : 'plan',
    ...(matchedEv ? { questionId: matchedEv.questionId, reference: matchedEv.reference } : {}) } };
}

// Effective version variables persisted on adoption: version defaults overlaid with the winning group's
// overrides. For question-driven confirmation/adoption, also preserve shared non-resource scientific
// variables from the verified cycle (while leaving per-cycle resource leases scoped to their cycle).
export function adoptedVars(version: Data | undefined, group: Data | undefined, round?: Data, includeCycleScientific = false): Data {
  const base = { ...(record(version?.vars) ? version.vars : {}), ...(record(group?.vars) ? group.vars : {}) };
  if (!includeCycleScientific || !round?.plan) return structuredClone(base);
  const resources = resourceKeys(round.plan);
  const shared = scientific({
    ...(record(round.plan.workloadVars) ? round.plan.workloadVars : {}),
    ...(record(round.plan.cycleVars) ? round.plan.cycleVars : {}),
  }, resources);
  return structuredClone({ ...base, ...shared });
}

// Adoption promotes what the version will run now, not only what it ran then:
// verify that the exact variables to be persisted, plus any file-backed config, still match the measured runs.
export function adoptionConfigIssue(d: Experiment, version: Data, round: Data | undefined, group: Data | undefined,
  nextVars: Data = adoptedVars(version, group), requireSelfReproducible = false): string | null {
  if (!round || !group) return null;
  const runs = activeRuns(round).filter((run: Data) => run.group === group.id && run.state === 'done' && !run.error);
  if (!runs.length) return null;
  const adopted = { ...version, vars: nextVars };
  const frozenRev = round.frozenExecutionRevisions?.[version.id] ?? round.executionRevisions?.[version.id];
  const execVersion = executionVersion(adopted, frozenRev ?? version.revisions?.at(-1)?.rev);
  if (requireSelfReproducible) {
    const baseConfig = typeof execVersion.config === 'string'
      ? readVersionConfigSync(d, version, execVersion)
      : (record(execVersion.config) ? execVersion.config : {});
    if (!baseConfig) return '目标版本的配置文件当前不可读或无法核实，不能采用；请重新验证后再采用';
    const standaloneEffective = fingerprint(scientific({ ...baseConfig, ...nextVars }, resourceKeys(round.plan)));
    if (runs.some((run: Data) => run.parameters?.format === 3 && run.parameters.effective !== standaloneEffective)) {
      return '即将保存的默认版本配置无法独立复现实测条件，不能自动采用；请确认所有非资源科学变量已纳入版本配置';
    }
  }
  if (typeof execVersion.config === 'string') {
    const baseConfig = readVersionConfigSync(d, version, execVersion);
    if (!baseConfig) return '目标版本的配置文件当前不可读或无法核实，不能采用；请重新验证后再采用';
    const resources = resourceKeys(round.plan);
    const overrides = { ...nextVars, ...(record(round.plan.workloadVars) ? round.plan.workloadVars : {}), ...round.plan.cycleVars };
    const currentEffective = fingerprint(scientific({ ...baseConfig, ...overrides }, resources));
    if (runs.some((run: Data) => run.parameters?.format === 3 && run.parameters.effective !== currentEffective)) {
      return '目标版本当前的有效配置已偏离实测记录，不能采用；请重新验证后再采用';
    }
  }
  if (round.plan?.frozen) {
    const { frozen: _dropFrozen, ...currentPlan } = round.plan;
    const projectedD = { ...d, versions: d.versions.map((v: Data) => v.id === version.id ? adopted : v) };
    const projectedGroup = { ...group, vars: {} };
    const workloadDrift = workloadChange(round, group, { plan: currentPlan }, projectedGroup, projectedD);
    if (workloadDrift) return `目标版本当前的负载已偏离实测记录（${workloadDrift}），不能采用；请重新验证后再采用`;
  }
  return null;
}
