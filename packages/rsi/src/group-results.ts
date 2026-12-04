// S6's shared, read-only view of one cycle. Publication policy is applied at the export boundary.
import { armOf } from './arms.js';
import { roundMetrics } from './compare.js';
import { comparison, matrix } from './cycles.js';
import { currentDeliveryJudgment } from './delivery.js';
import { groupSkip, isAppendedUnpaired } from './groups.js';
import { resourceKeys, scientific } from './parameters.js';
import { quickRuns } from './quick.js';
import { historicalNewRuleAssessment } from './questions.js';
import { gateCompare, workloadOf } from './workload.js';
import type { Data, Experiment } from './types.js';

export function resultRunState(round: Data, run: Data): string {
  if (run.state === 'done' || run.state === 'skipped') return run.state;
  if (run.state === 'cancelled' || round.state === 'aborted' || round.state === 'aborting') return 'aborted';
  if (round.state === 'interrupted' && (run.retryable || run.state !== 'failed')) return 'interrupted';
  if (run.state === 'failed') return 'failed';
  return run.state === 'running' ? 'running' : 'queued';
}

function groupState(round: Data, group: Data, runs: Data[], quick: Data | undefined, skipped: Data | undefined) {
  if (skipped) return 'skipped';
  if (group.reuse) return 'reference';
  if (runs.length && runs.every(run => run.state === 'done' && !run.error)) return 'done';
  if (round.state === 'aborted' || round.state === 'aborting') return 'aborted';
  if (round.state === 'interrupted') return 'interrupted';
  if (runs.some(run => run.state === 'running') || quick?.state === 'running') return 'running';
  if (runs.some(run => resultRunState(round, run) === 'queued') || quick?.state === 'queued') return 'queued';
  if (quick?.state === 'failed' || runs.some(run => run.state === 'failed' || run.error)) return 'failed';
  return 'queued';
}

function conditionsOf(d: Experiment, round: Data, group: Data): Data {
  const version = d.versions?.find((v: Data) => v.id === group.version);
  const arm = d.arms?.find((a: Data) => a.no === armOf(d, round.n, group.id));
  const work = workloadOf(round, group, d);
  const declared = arm?.declaredVars ?? {
    ...version?.vars, ...(group.vars ?? group.overrides), ...round.plan.workloadVars, ...round.plan.cycleVars,
  };
  return {
    ...scientific({ ...declared, ...work.vars }, resourceKeys(round.plan)),
    ...(work.dataset == null ? {} : { dataset: work.dataset }),
    ...(work.spec == null ? {} : { spec: work.spec }),
    version: group.version ?? null,
    method: group.method ?? round.plan.frozen?.method ?? null,
  };
}

export function projectCycleResults(d: Experiment, round: Data, recorded?: Data) {
  const scale = roundMetrics(d, round);
  const groups: Data[] = round.plan?.groups ?? [];
  const snapshot = recorded ?? (round.report?.compare && ['done', 'repaired'].includes(round.state)
    ? gateCompare(round, round.report.compare)
    : groups.length ? comparison(d, round) : {});
  const cells: Data[] = recorded?.matrix ?? snapshot.matrix ?? (groups.length ? matrix(d, round) : []);
  const delivery = currentDeliveryJudgment(scale, round);
  const newRule = historicalNewRuleAssessment(d, round);
  const rows = groups.map(group => {
    const runs: Data[] = (round.runs ?? []).filter((run: Data) => run.group === group.id);
    const quick = quickRuns(round).find(run => run.group === group.id);
    const skipped = groupSkip(round, group.id);
    const served = delivery?.groups.find((entry: Data) => entry.group === group.id);
    const readouts: string[] = served
      ? [...new Set<string>([delivery.criterion.best, ...delivery.criterion.readouts])].slice(0, 3)
      : (scale.items ?? []).filter((item: Data) => !item.guard).slice(0, 3).map((item: Data) => item.id);
    const points: Data[] = served?.seeds ?? [];
    const measured = points.filter(point => point.status === 'measured').length;
    const deliveryStatus = !served || group.reuse ? null
      : measured === points.length && points.length ? 'met'
      : measured > 0 ? 'partial'
      : points.some(point => point.status === 'missing-points' || point.status === 'missing-curve' || point.status === 'no-evidence') ? 'missing'
      : points.some(point => point.status === 'outside-limits') ? 'outside-limits'
      : points.some(point => point.status === 'failed') ? 'failed'
      : skipped ? 'skipped' : 'pending';
    const table = scale.slices?.find((entry: Data) => entry.id === delivery?.criterion.table);
    const keyMetrics = readouts.map(metricKey => {
      const definition = (served ? table?.stats : scale.items)?.find((item: Data) => item.id === metricKey);
      const cell = served ? served.stats[metricKey] : cells.find(entry => entry.group === group.id && entry.metric === metricKey);
      return { metricKey, label: definition?.name ?? metricKey, unit: definition?.unit ?? '', n: cell?.n ?? 0, mean: cell?.mean ?? null, sd: cell?.sd ?? null };
    });
    // Include all guard observations in the assessment, with a compact list of actual violations for the table.
    const guardrails = (scale.items ?? []).filter((item: Data) => item.guard).flatMap((item: Data) =>
      runs.filter(run => run.state === 'done' && run.error?.kind !== 'env').map(run => {
        const value = run.metrics?.[item.id];
        const found = typeof value === 'number' && Number.isFinite(value);
        const passed = found && (item.dir === 'up' ? value >= item.threshold : value <= item.threshold);
        return { metricKey: item.id, label: item.name ?? item.id, unit: item.unit ?? '', direction: item.dir, threshold: item.threshold,
          value: found ? value : null, status: !found ? 'missing' : passed ? 'passed' : 'failed', runId: run.id };
      }));
    const comparisons: Data[] = (snapshot.evidence ?? []).filter((entry: Data) => entry.group === group.id).map((entry: Data) => ({
      ...entry, metricKey: snapshot.metric,
      referenceFrom: groups.find(ref => ref.id === entry.reference)?.reuse ?? null,
    }));
    return {
      groupId: group.id, armNo: armOf(d, round.n, group.id), label: group.label ?? group.id,
      version: group.version ?? null, role: group.control ? 'control' : group.role === 'baseline' ? 'baseline' : 'experiment',
      method: group.method ?? round.plan.frozen?.method ?? null, notes: group.notes ?? null,
      labels: conditionsOf(d, round, group), diffLabels: {} as Data,
      reusedFrom: group.reuse ?? null, appended: group.appended ?? null, unpaired: isAppendedUnpaired(round, group),
      state: groupState(round, group, runs, quick, skipped),
      stateReason: skipped?.reason ?? quick?.error?.raw ?? runs.find(run => run.error)?.error?.raw ?? null,
      quick: quick ? { state: resultRunState(round, quick), metrics: quick.metrics ?? null, reason: quick.error?.raw ?? null } : null,
      runs: group.reuse ? [] : runs, keyMetrics, selectedPoints: points, deliveryStatus, comparisons, guardrails,
      historicalComparability: newRule?.items?.find((item: Data) => item.group === group.id) ?? null,
      guardrailViolations: guardrails.filter((guard: Data) => guard.status === 'failed'),
    };
  });
  const common: [string, unknown][] = [];
  const diffLabelKeys = [...new Set(rows.flatMap(row => Object.keys(row.labels)))].filter(key => {
    const first = rows[0]?.labels[key];
    if (!rows.every(row => Object.hasOwn(row.labels, key) && JSON.stringify(row.labels[key]) === JSON.stringify(first))) return true;
    common.push([key, first]);
    return false;
  });
  for (const row of rows) row.diffLabels = Object.fromEntries(diffLabelKeys.filter(key => Object.hasOwn(row.labels, key)).map(key => [key, row.labels[key]]));
  return { cycle: round.n, scale, questions: round.plan?.questions ?? [], commonLabels: Object.fromEntries(common), diffLabelKeys, rows, delivery, newRule };
}

export type CycleResults = ReturnType<typeof projectCycleResults>;

export function cycleResultRow(projection: CycleResults, groupId: string) {
  return projection.rows.find(row => row.groupId === groupId);
}

// A/A runs can share one arm. Callers picking a particular row should use its group ID.
export function cycleRowsForArm(projection: CycleResults, armNo: number) {
  return projection.rows.filter(row => row.armNo === armNo);
}
