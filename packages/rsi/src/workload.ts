import type { Data } from './types.js';

const LABELS = { dataset: '测试集', spec: '规格' } as const;
type Workload = Record<keyof typeof LABELS, string | null>;

// What a group was measured on: the plan's common test set and spec, overridden per group
// (the same merge the overview and the cycle tables use).
export function workloadOf(round: Data, group: Data | undefined): Workload {
  const { dataset, spec } = { ...round?.plan?.comparison, ...group?.comparison };
  return { dataset: dataset || null, spec: spec || null };
}

function difference(a: Workload, b: Workload): string | null {
  const differs = (Object.keys(LABELS) as (keyof typeof LABELS)[]).filter(key => a[key] !== b[key]);
  return differs.length
    ? `不同负载，不比较（${differs.map(key => `${LABELS[key]}：${a[key] ?? '未写'} 对 ${b[key] ?? '未写'}`).join('；')}）`
    : null;
}

// Groups measured on different workloads are never compared: a "win" there changed the test,
// not the method. A workload written for only one of the two groups is a difference too.
export function workloadMismatch(round: Data, group: Data | undefined, reference: Data | undefined): string | null {
  if (!group || !reference || group.id === reference.id) return null;
  return difference(workloadOf(round, group), workloadOf(round, reference));
}

// Evidence carried from one cycle into another (a candidate's re-test, a lower tier's win) must
// come from the same workload. A plan not yet run is passed as { plan }.
export function workloadChange(from: Data, fromGroup: Data | undefined, to: Data, toGroup: Data | undefined): string | null {
  return difference(workloadOf(from, fromGroup), workloadOf(to, toGroup));
}

// A candidate is evidence only if the arm it was elected from was comparable with its own cycle's reference.
export function candidateSourceIssue(d: Data, candidate: Data | undefined): string | null {
  const source = candidate && d.rounds?.find((r: Data) => r.n === candidate.cycle);
  return source ? workloadMismatch(source, source.plan?.groups?.find((g: Data) => g.id === candidate.id), referenceOf(source)) : null;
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
  if (!Array.isArray(compare.groups)) return compare;
  const reference = referenceOf(round, compare);
  let changed = false;
  const groups = compare.groups.map((entry: Data) => {
    const reason = workloadMismatch(round, round.plan?.groups?.find((g: Data) => g.id === entry.group), reference);
    if (!reason) return entry;
    changed = true;
    return { ...entry, delta: null, eligible: false, beatsControl: false, workload: reason };
  });
  return changed ? { ...compare, groups } : compare;
}

export const gatedCompare = (round: Data): Data | undefined => round?.report?.compare ? gateCompare(round, round.report.compare) : undefined;
