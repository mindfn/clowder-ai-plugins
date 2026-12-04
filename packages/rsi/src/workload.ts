import { fingerprint } from './parameters.js';
import { record } from './store.js';
import { executionVersion, readVersionConfigSync } from './versions.js';
import type { Data } from './types.js';

const LABELS = { dataset: '测试集', spec: '规格' } as const;
// vars holds the values of the executor's registered workload variables, and is left out when there are none.
type Workload = Record<keyof typeof LABELS, string | null> & { vars?: Data; unresolved?: string };

const shown = (value: unknown) => value === undefined ? '未写' : typeof value === 'string' ? value : JSON.stringify(value);
const same = (a: unknown, b: unknown) => a === undefined || b === undefined ? a === b : fingerprint({ v: a }) === fingerprint({ v: b });
const pickVars = (values: Data, keys: string[]): Data =>
  Object.fromEntries(keys.filter(key => Object.hasOwn(values, key)).map(key => [key, values[key]]));

// Declared workload for arm identity and start-time freeze (DESIGN §0.6 第 11 项): never reads file-backed
// config bytes from disk, so changing file contents at the same path preserves the arm number while flagging
// unverified workload keys to be resolved from actual run records and reuse checks.
export function declaredWorkload(d: Data, plan: Data | undefined, group: Data | undefined): { dataset: string | null; spec: string | null; vars: Data; unverified?: true } {
  const { dataset, spec } = { ...plan?.comparison, ...group?.comparison };
  const keys: string[] = plan?.frozen?.workloadVars ?? d.executor?.workloadVars ?? [];
  if (!keys.length) return { dataset: dataset || null, spec: spec || null, vars: {} };
  const version = d.versions?.find((v: Data) => v.id === (group?.version || d.objective?.currentVersion));
  const overrides: Data = { ...version?.vars, ...(group?.vars ?? group?.overrides), ...(record(plan?.workloadVars) ? plan.workloadVars : {}), ...plan?.cycleVars };
  const base: Data = record(version?.config) ? version.config : {};
  const unverified = typeof version?.config === 'string' && keys.some(key => !Object.hasOwn(overrides, key));
  return { dataset: dataset || null, spec: spec || null, vars: pickVars({ ...base, ...overrides }, keys), ...(unverified ? { unverified: true as const } : {}) };
}

// The registered workload variables as the executor reads them: base config (inline or file), version defaults,
// group vars, carried confirmation workloadVars, then cycleVars.
function workloadVars(d: Data, plan: Data | undefined, group: Data | undefined): { vars: Data; unresolved?: string } {
  const keys: string[] = plan?.frozen?.workloadVars ?? d.executor?.workloadVars ?? [];
  if (!keys.length) return { vars: {} };
  const version = d.versions?.find((v: Data) => v.id === (group?.version || d.objective?.currentVersion));
  const overrides: Data = { ...version?.vars, ...(group?.vars ?? group?.overrides), ...(record(plan?.workloadVars) ? plan.workloadVars : {}), ...plan?.cycleVars };
  let base: Data = {};
  if (record(version?.config)) {
    base = version.config;
  } else if (typeof version?.config === 'string' && keys.some(key => !Object.hasOwn(overrides, key))) {
    const resolved = readVersionConfigSync(d, version, executionVersion(version));
    if (!resolved) return { vars: pickVars(overrides, keys), unresolved: '配置文件中的负载变量尚未核实' };
    base = resolved;
  }
  return { vars: pickVars({ ...base, ...overrides }, keys) };
}

// What a group was measured on: the plan's common test set and spec, overridden per group (the same merge
// the overview and the cycle tables use), and its workload variables. Completed runs' recorded workload vars
// override static projections so file-backed configs and mid-cycle drifts are always caught.
export function workloadOf(round: Data, group: Data | undefined, d?: Data): Workload {
  const frozen = group && round?.plan?.frozen?.workloads?.[group.id];
  const { dataset, spec } = frozen || { ...round?.plan?.comparison, ...group?.comparison };
  const keys: string[] = round?.plan?.frozen?.workloadVars ?? d?.executor?.workloadVars ?? [];
  if (group && Array.isArray(round?.runs) && keys.length) {
    const done = round.runs.filter((run: Data) => run.group === group.id && run.state === 'done' && !run.error);
    const recorded = done.filter((run: Data) => record(run.workload));
    if (recorded.length) {
      if (recorded.length < done.length) return { dataset: dataset || null, spec: spec || null, unresolved: '部分运行缺少实际负载记录' };
      const first = recorded[0].workload, sig = fingerprint(first);
      if (recorded.some((run: Data) => fingerprint(run.workload) !== sig)) {
        return { dataset: dataset || null, spec: spec || null, unresolved: '同组不同种子的负载变量不一致' };
      }
      return { dataset: dataset || null, spec: spec || null, ...(Object.keys(first).length ? { vars: first } : {}) };
    }
    if (frozen?.unverified) return { dataset: dataset || null, spec: spec || null, unresolved: '配置文件中的负载变量尚未由实际运行核实' };
  }
  if (frozen) {
    if (frozen.unverified) return { dataset: dataset || null, spec: spec || null, unresolved: '配置文件中的负载变量尚未由实际运行核实' };
    return { dataset: dataset || null, spec: spec || null, ...(frozen.vars && Object.keys(frozen.vars).length ? { vars: frozen.vars } : {}) };
  }
  if (d) {
    const projected = workloadVars(d, round?.plan, group);
    if (projected.unresolved) return { dataset: dataset || null, spec: spec || null, unresolved: projected.unresolved };
    return { dataset: dataset || null, spec: spec || null, ...(Object.keys(projected.vars).length ? { vars: projected.vars } : {}) };
  }
  return { dataset: dataset || null, spec: spec || null };
}

function difference(a: Workload, b: Workload): string | null {
  if (a.unresolved || b.unresolved) return `不同负载，不比较（${a.unresolved || b.unresolved}）`;
  const differs = (Object.keys(LABELS) as (keyof typeof LABELS)[]).filter(key => a[key] !== b[key])
    .map(key => `${LABELS[key]}：${a[key] ?? '未写'} 对 ${b[key] ?? '未写'}`);
  const left = a.vars || {}, right = b.vars || {};
  for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort())
    if (!same(left[key], right[key])) differs.push(`负载变量 ${key}：${shown(left[key])} 对 ${shown(right[key])}`);
  return differs.length ? `不同负载，不比较（${differs.join('；')}）` : null;
}

// Groups measured on different workloads are never compared: a "win" there changed the test,
// not the method. A workload written for only one of the two groups is a difference too.
export function workloadMismatch(round: Data, group: Data | undefined, reference: Data | undefined, d?: Data): string | null {
  if (!group || !reference || group.id === reference.id) return null;
  return difference(workloadOf(round, group, d), workloadOf(round, reference, d));
}

// Evidence carried from one cycle into another (a candidate's re-test, a lower tier's win) must
// come from the same workload. A plan not yet run is passed as { plan }, with d to project its workload
// variables. A cycle started before they were frozen has none, so it differs from a target that has
// some: nothing is carried rather than a guess.
export function workloadChange(from: Data, fromGroup: Data | undefined, to: Data, toGroup: Data | undefined, d?: Data): string | null {
  return difference(workloadOf(from, fromGroup), workloadOf(to, toGroup, d));
}

// A candidate is evidence only if the arm it was elected from was comparable with its own cycle's reference.
export function candidateSourceIssue(d: Data, candidate: Data | undefined): string | null {
  const source = candidate && d.rounds?.find((r: Data) => r.n === candidate.cycle);
  if (!source) return null;
  const group = source.plan?.groups?.find((g: Data) => g.id === candidate.id);
  const ref = candidate?.evidence?.reference
    ? source.plan?.groups?.find((g: Data) => g.id === candidate.evidence.reference)
    : referenceOf(source);
  return workloadMismatch(source, group, ref, d);
}

// The group a cycle's whole-round comparison was measured against.
export function referenceOf(round: Data, compare: Data | undefined = round?.report?.compare): Data | undefined {
  const groups: Data[] = round?.plan?.groups || [];
  return compare?.against ? groups.find(g => g.id === compare.against) : groups.find(g => g.control);
}

// Every reader that takes a comparison as evidence goes through this check, so a comparison
// written before it existed can neither elect a candidate nor count for tiers, hypotheses or
// adoption. It returns a copy; stored reports keep what was recorded, including absolute readings.
export function gateCompare(round: Data, compare: Data): Data {
  const planGroups: Data[] = round?.plan?.groups || [];
  const byId = new Map<string, Data>(planGroups.map((g) => [g.id, g]));
  let changed = false;

  const gatePair = (pair: Data): Data => {
    if (!pair?.reference) return pair;
    const reason = workloadMismatch(round, byId.get(pair.group), byId.get(pair.reference));
    if (!reason) return pair;
    changed = true;
    return { ...pair, delta: null, eligible: false, beats: false, comparable: false, workload: reason };
  };

  let groups = compare.groups;
  if (Array.isArray(compare.groups)) {
    const reference = referenceOf(round, compare);
    groups = compare.groups.map((entry: Data) => {
      const ref = entry.reference ? byId.get(entry.reference) : reference;
      const reason = workloadMismatch(round, byId.get(entry.group), ref);
      if (!reason) return entry;
      changed = true;
      return { ...entry, delta: null, eligible: false, beatsControl: false, workload: reason };
    });
  }

  let evidence = compare.evidence;
  if (Array.isArray(compare.evidence)) {
    evidence = compare.evidence.map(gatePair);
  }

  let questions = compare.questions;
  if (Array.isArray(compare.questions)) {
    questions = compare.questions.map((q: Data) => Array.isArray(q.pairs) ? { ...q, pairs: q.pairs.map(gatePair) } : q);
  }

  const comparable = changed && Array.isArray(evidence)
    ? evidence.some((e: Data) => e.comparable)
    : compare.comparable;
  return changed ? { ...compare, comparable, ...(groups ? { groups } : {}), ...(evidence ? { evidence } : {}), ...(questions ? { questions } : {}) } : compare;
}

export const gatedCompare = (round: Data): Data | undefined => round?.report?.compare ? gateCompare(round, round.report.compare) : undefined;
