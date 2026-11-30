import { roundMetrics, roundMetricVersion } from './compare.js';
import { fingerprint } from './parameters.js';
import { record } from './store.js';
import type { Data, Experiment } from './types.js';

export type ComparisonScope = { dataset?: string; spec?: string };
type Scope = ComparisonScope & { scenario?: string };
type Reading = { mean: number; spread: number | null; guardPassed: boolean | null };
type Observation = { cycle: number; group: string; label: string; version: string; readings: Record<string, Reading>; promotedFrom?: { version: string; cycle: number; group: string } };
type ComparisonRow = {
  scope: Scope;
  champion: Observation;
  baseline: Observation | null;
  metrics: { id: string; name: string; unit: string; dir: string; guard: boolean; threshold: number | null; champion: Reading; baseline: Reading | null; delta: number | null }[];
};
export type ChampionVsBaseline = {
  championVersion: string;
  metricVersion: string;
  baselineMode: 'explicit' | 'v1';
  rows: ComparisonRow[];
  notice: string | null;
};

export function validComparisonScope(value: unknown): boolean {
  return value === undefined || record(value) && Object.entries(value).every(([key, item]) =>
    (key === 'dataset' || key === 'spec') && typeof item === 'string' && item === item.trim() && item.length > 0 && item.length <= 240);
}

export function groupUsesVersionDefaults(group: Data, version: Data | undefined): boolean {
  const defaults = version?.vars ?? {};
  return fingerprint({ ...defaults, ...group.vars }) === fingerprint(defaults);
}

function scaleIdentity(scale: Data): string {
  const metrics = (scale.items || []).map((m: Data) => ({
    id: m.id, dir: m.dir, how: m.how ?? null, unit: m.unit ?? '', guard: !!m.guard,
    threshold: m.threshold ?? null, minDelta: m.minDelta ?? null, margin: m.margin ?? null,
  })).sort((a: Data, b: Data) => a.id.localeCompare(b.id));
  return fingerprint({ metrics, slices: scale.slices || [] });
}

function observe(round: Data, group: Data, version: string, metrics: Data[]): Observation | null {
  const seeds: number[] = round.plan?.seeds || [];
  const runs: Data[] = (round.runs || []).filter((r: Data) => r.group === group.id);
  if (!seeds.length || runs.length !== seeds.length || new Set(runs.map(r => r.seed)).size !== seeds.length
      || runs.some(r => !seeds.includes(r.seed) || r.state !== 'done' || r.error || r.evidence === false)) return null;
  const entries: [string, Reading][] = [];
  for (const metric of metrics) {
    const values = runs.map(r => r.metrics?.[metric.id]);
    if (!values.every(value => typeof value === 'number' && Number.isFinite(value))) return null;
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const spread = values.length > 1 ? Math.sqrt(values.reduce((s, x) => s + (x - mean) ** 2, 0) / (values.length - 1)) : null;
    const guardPassed = metric.guard && Number.isFinite(metric.threshold)
      ? values.every(value => metric.dir === 'up' ? value >= metric.threshold : value <= metric.threshold) : null;
    entries.push([metric.id, { mean, spread, guardPassed }]);
  }
  return { cycle: round.n, group: group.id, label: group.label || group.id, version, readings: Object.fromEntries(entries) };
}

// The plan may declare the common scope, and individual groups can override it.
// Untagged legacy measurements match only when their recorded group/round inputs agree.
function scopeOf(round: Data, group: Data): { scope: Scope; key: string } {
  const scenario = round.scenario || round.plan?.scenario;
  const { dataset, spec } = { ...round.plan?.comparison, ...group.comparison };
  const scope: Scope = { ...(scenario ? { scenario } : {}), ...(dataset ? { dataset } : {}), ...(spec ? { spec } : {}) };
  const legacyInputs = dataset && spec ? null : { ...group.vars, ...round.plan?.cycleVars };
  return { scope, key: fingerprint([scope, legacyInputs]) };
}

export function championVsBaseline(d: Experiment): ChampionVsBaseline {
  const championVersion = d.objective.currentVersion;
  const metricVersion = roundMetricVersion(d, null);
  const metrics: Data[] = d.metrics?.items || [];
  const currentScale = scaleIdentity(d.metrics || {});
  const rounds: Data[] = d.rounds || [];
  const versions = new Map<string, Data>(d.versions.map((v: Data) => [v.id, v]));
  const champVer = versions.get(championVersion);
  const pf = champVer?.promotedFrom;
  const groupVersionOf = (round: Data, group: Data) => group.version || (group.control || round.plan?.baseline ? round.version : undefined);
  const tagged = d.versions.some((v: Data) => v.id !== championVersion && v.role === 'baseline')
    || rounds.some(r => r.plan?.groups?.some((g: Data) => g.role === 'baseline' && groupVersionOf(r, g) !== championVersion));
  const result: ChampionVsBaseline = { championVersion, metricVersion, baselineMode: tagged ? 'explicit' : 'v1', rows: [], notice: null };
  const candidates = new Map<string, { scope: Scope; champion: Observation }>();
  const baselines = new Map<string, Observation>();
  const validRound = (round: Data) => round.state === 'done' && !round.aborted && roundMetricVersion(d, round) === metricVersion
    && scaleIdentity(roundMetrics(d, round)) === currentScale;
  if (metrics.some(m => !m.guard)) {
    for (const round of rounds) {
      if (!validRound(round)) continue;
      for (const group of round.plan?.groups || []) {
        const version = groupVersionOf(round, group);
        if (!version) continue;
        const versionRecord = versions.get(version);
        const defaultVars = groupUsesVersionDefaults(group, versionRecord);
        const isPromotedSource = !!pf && round.n === pf.cycle && group.id === pf.group && version === pf.version;
        const isBaseline = version !== championVersion && !isPromotedSource
          && (group.role === 'baseline' || defaultVars && (tagged ? versionRecord?.role === 'baseline' : version === 'v1'));
        const isChampion = version === championVersion && defaultVars;
        if (!isBaseline && !isChampion) continue;
        const point = observe(round, group, version, metrics);
        if (!point) continue;
        const { scope, key } = scopeOf(round, group);
        if (isBaseline && (baselines.get(key)?.cycle ?? -1) <= point.cycle) baselines.set(key, point);
        const prior = candidates.get(key)?.champion;
        if (isChampion && (!prior || prior.cycle < point.cycle || prior.cycle === point.cycle && group.control)) candidates.set(key, { scope, champion: point });
      }
    }
    if (!candidates.size && pf && typeof pf.cycle === 'number' && typeof pf.group === 'string' && typeof pf.version === 'string') {
      const round = rounds.find(r => r.n === pf.cycle);
      const group = round && validRound(round) ? (round.plan?.groups || []).find((g: Data) => g.id === pf.group) : null;
      if (round && group && group.role !== 'baseline' && groupVersionOf(round, group) === pf.version) {
        const point = observe(round, group, pf.version, metrics);
        if (point) {
          const { scope, key } = scopeOf(round, group);
          candidates.set(key, { scope, champion: { ...point, promotedFrom: { version: pf.version, cycle: pf.cycle, group: pf.group } } });
        }
      }
    }
  }
  result.rows = [...candidates.entries()].map(([key, { scope, champion }]) => {
    const baseline = baselines.get(key) || null;
    return { scope, champion, baseline, metrics: metrics.map(m => ({
      id: m.id, name: m.name || m.id, unit: m.unit || '', dir: m.dir, guard: !!m.guard,
      threshold: Number.isFinite(m.threshold) ? m.threshold : null,
      champion: champion.readings[m.id], baseline: baseline?.readings[m.id] ?? null,
      delta: baseline ? champion.readings[m.id].mean - baseline.readings[m.id].mean : null,
    })) };
  }).sort((a, b) => b.champion.cycle - a.champion.cycle);
  if (!result.rows.length) result.notice = '当前稳定版尚无同量尺的完整实测。';
  else if (result.rows.some(row => !row.baseline)) result.notice = '需给基线补测同口径锚点。';
  return result;
}
