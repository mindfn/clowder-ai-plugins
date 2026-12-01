import { groupSkip } from './groups.js';
import { fingerprint } from './parameters.js';
import { record } from './store.js';
import type { Data } from './types.js';

interface DeliveryLimit {
  stat: string;
  dir: 'up' | 'down';
  threshold: number;
}

interface DeliveryCriterion {
  table: string;
  best: string;
  limits: DeliveryLimit[];
  readouts: string[];
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export function deliveryCriterionIssue(scale: Data): string | null {
  const criterion = scale.delivery;
  if (criterion === undefined) return null;
  if (!record(criterion) || !Array.isArray(criterion.limits) || !criterion.limits.length
    || !Array.isArray(criterion.readouts) || criterion.readouts.length > 3
    || new Set([criterion.best, ...criterion.readouts]).size > 3) {
    return '交付判据需要填写曲线表、择优指标、至少一项限值和最多三项同点读数。';
  }
  const table = Array.isArray(scale.slices) ? scale.slices.find((spec: Data) => spec.id === criterion.table) : undefined;
  const stats = new Set(table?.stats.map((stat: Data) => stat.id) ?? []);
  if (!stats.has(criterion.best) || !criterion.readouts.every((stat: string) => stats.has(stat))
    || criterion.limits.some((limit: unknown) => !record(limit) || !stats.has(limit.stat)
      || !['up', 'down'].includes(limit.dir) || !finite(limit.threshold))) {
    return '交付判据使用的指标必须登记在同一张曲线表中，限值必须是有限数值。';
  }
  return null;
}

function selectPoint(rows: Data[], criterion: DeliveryCriterion, dir: string, readouts: string[]) {
  let best: Data | undefined;
  const missing: { at: number | string; stats: string[] }[] = [];
  const required = [...new Set([criterion.best, ...criterion.limits.map(limit => limit.stat)])];
  for (const row of rows) {
    if (criterion.limits.some(({ stat, dir, threshold }) => {
      const value = row.values?.[stat];
      return finite(value) && (dir === 'up' ? value < threshold : value > threshold);
    })) continue;
    const missingStats = required.filter(stat => !finite(row.values?.[stat]));
    if (missingStats.length) {
      missing.push({ at: row.at, stats: missingStats });
      continue;
    }
    const value = row.values[criterion.best];
    if (!best || (dir === 'up' ? value > best.values[criterion.best] : value < best.values[criterion.best])) best = row;
  }
  if (!rows.length) return { status: 'missing-curve' as const };
  if (missing.length) return { status: 'missing-points' as const, missing };
  if (!best) return { status: 'outside-limits' as const };
  const { at, values } = best;
  const absentReadouts = readouts.filter(stat => !finite(values[stat]));
  if (absentReadouts.length) return { status: 'missing-points' as const, missing: [{ at, stats: absentReadouts }] };
  return { status: 'measured' as const, at, values: Object.fromEntries(readouts.map(stat => [stat, values[stat]])) };
}

// Evaluate each seed at one actual point before aggregating across seeds.
export function deliveryJudgment(scale: Data, round: Data) {
  const criterion: DeliveryCriterion | undefined = scale.delivery;
  if (!criterion || deliveryCriterionIssue(scale)) return;
  const table = scale.slices.find((spec: Data) => spec.id === criterion.table);
  const dir = table.stats.find((stat: Data) => stat.id === criterion.best).dir;
  const readouts = [...new Set([criterion.best, ...criterion.readouts])];
  const byGroup = new Map<string, Map<number, Data>>();
  for (const run of round.runs ?? []) {
    let seeds = byGroup.get(run.group);
    if (!seeds) byGroup.set(run.group, seeds = new Map());
    seeds.set(run.seed, run);
  }
  const groups = round.plan.groups.map((group: Data) => {
    const runs = byGroup.get(group.id);
    const skipped = groupSkip(round, group.id);
    const seeds = round.plan.seeds.map((seed: number) => {
      const run = runs?.get(seed);
      return { seed, run: run?.id ?? null, ...(skipped || !run || run.error || run.state !== 'done' || run.evidence === false
        ? { status: skipped ? 'skipped' : run?.error || run?.state === 'failed' ? 'failed' : run?.evidence === false ? 'no-evidence' : 'pending' }
        : selectPoint(run.slices?.[criterion.table] ?? [], criterion, dir, readouts)) };
    });
    const selected = seeds.filter((seed: Data) => seed.status === 'measured');
    const stats = Object.fromEntries(readouts.map(stat => {
      const n = selected.length;
      const mean = n ? selected.reduce((sum: number, seed: Data) => sum + seed.values[stat], 0) / n : null;
      const sd = n > 1 ? Math.sqrt(selected.reduce((sum: number, seed: Data) => sum + (seed.values[stat] - mean!) ** 2, 0) / (n - 1)) : null;
      return [stat, { n, mean, sd }];
    }));
    return { group: group.id, seeds, stats };
  });
  return { version: fingerprint({ metricVersion: scale.version, criterion, dir }), criterion, groups };
}

export function currentDeliveryJudgment(scale: Data, round: Data) {
  const reviews = round.deliveryReviews ?? [];
  const latest = reviews.at(-1);
  const judgment = latest ? deliveryJudgment({ ...scale, delivery: latest.criterion }, round)
    : round.report?.compare?.delivery ?? deliveryJudgment(scale, round);
  // The journal is append-only. Restoring an earlier criterion reuses its content hash and advances the revision.
  return judgment && { ...judgment, revision: reviews.length + 1 };
}
