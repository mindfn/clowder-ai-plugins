import { activeGroups, activeRuns, controlSkipped } from './groups.js';
import { gatedCompare, referenceOf, workloadMismatch } from './workload.js';
import { fingerprint, plannedParameters, parametersMatch } from './parameters.js';
import { executionVersion } from './versions.js';
import type { Data, Experiment } from './types.js';

export interface ManualAdoption {
  vars: Data;
  executionRevision: number;
  source: { version: string; cycle: number; group: string; evidence: 'plan' | 'parameters' };
}

// Human adoption identifies a measured arm, not just a code version. In particular,
// two non-control arms of the same version cannot share a whole-cycle keep verdict.
export function manualPromotionEvidence(d: Experiment, versionId: string, cycle?: number, groupId?: string): ManualAdoption | null {
  const version = d.versions.find((v: Data) => v.id === versionId);
  if (!version) return null;
  const candidates = (r: Data): Data[] => activeGroups(r).filter((g: Data) => !g.control && g.id !== 'control' && g.role !== 'baseline');
  const rounds = d.rounds.filter((r: Data) => candidates(r).some((g: Data) => g.version === versionId)).sort((a: Data,b: Data) => a.n-b.n);
  const round = cycle === undefined ? rounds.at(-1) : rounds.find((r: Data) => r.n === cycle);
  if (!round || controlSkipped(round)) return null;
  const arms = candidates(round);
  const group = groupId === undefined ? (arms.length === 1 ? arms[0] : undefined) : arms.find((g: Data) => g.id === groupId);
  if (!group || group.version !== versionId) return null;
  // A single arm has no per-arm verdict, so the workload is checked here for every arm, not only through the stored comparison.
  if (workloadMismatch(round, group, referenceOf(round))) return null;
  const veto = rounds.filter((r: Data) => r.report?.disposition === 'dead_end' || ['rollback','sunset'].includes(r.report?.verdict)).at(-1)?.n ?? -1;
  if (round.n <= veto || round.state !== 'done' || round.aborted || round.report?.verdict !== 'keep' || !round.plan.seeds?.length) return null;
  if (arms.length !== 1 && !gatedCompare(round)?.groups?.some((c: Data) => c.group === group.id && c.eligible === true && c.beatsControl === true)) return null;
  const measured = activeRuns(round);
  if (!measured.length || measured.some((run: Data) => run.error || run.state !== 'done' || run.evidence !== true)) return null;
  if (!activeGroups(round).every((g: Data) => round.plan.seeds.every((seed: number) => measured.some((run: Data) => run.group === g.id && run.seed === seed)))) return null;
  const runs = measured.filter((run: Data) => run.group === group.id);
  const metrics = round.metrics || d.metricHistory?.find((m: Data) => m.version === round.metricVersion) || (!round.metricVersion || round.metricVersion === d.metrics.version ? d.metrics : undefined);
  if (!metrics) return null;
  const guards = metrics.items.filter((m: Data) => m.guard);
  if (runs.some((run: Data) => guards.some((m: Data) => {
    const value = run.metrics?.[m.id];
    return typeof value !== 'number' || !Number.isFinite(value) || typeof m.threshold !== 'number' || (m.dir === 'up' ? value < m.threshold : value > m.threshold);
  }))) return null;
  const vars = { ...version.vars, ...group.vars };
  // A one-cycle override must not silently replace the treatment being adopted.
  if (Object.entries(round.plan.cycleVars || {}).some(([key,value]) => key in vars && fingerprint(value) !== fingerprint(vars[key]))) return null;
  const executionRevision = round.executionRevisions?.[versionId] ?? 0;
  const expected = plannedParameters({ ...executionVersion(version, executionRevision), vars }, { ...group, vars: {} }, round.plan);
  if (runs.some((run: Data) => run.parameters !== undefined && !parametersMatch(run.parameters, expected))) return null;
  return { vars: structuredClone(vars), executionRevision, source: { version: versionId, cycle: round.n, group: group.id,
    evidence: runs.every((run: Data) => run.parameters !== undefined) ? 'parameters' : 'plan' } };
}
