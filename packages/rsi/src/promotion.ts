import type { Data, Experiment } from './types.js';

// Explicit human adoption is a separate path from automatic tier promotion.
// It still needs completed measurements for this version, not a peer/control's keep.
export function manualPromotionEvidence(d: Experiment, version: string): number[] {
  const groups = (r: Data): Data[] => (r.plan?.groups || []).filter((g: Data) => g.version === version &&
    ((!g.control && g.id !== 'control') || r.plan.groups.every((x: Data) => x.version === version)));
  const rounds = d.rounds.filter((r: Data) => groups(r).length).sort((a: Data,b: Data) => a.n-b.n);
  const veto = rounds.filter((r: Data) => r.report?.disposition === 'dead_end' || ['rollback','sunset'].includes(r.report?.verdict)).at(-1)?.n ?? -1;
  return rounds.filter((r: Data) => {
    if (r.n <= veto || r.state !== 'done' || r.aborted || r.report?.verdict !== 'keep' || !r.plan.seeds?.length) return false;
    const targets = groups(r);
    const otherCandidates = r.plan.groups.some((g: Data) => !g.control && g.id !== 'control' && g.version !== version);
    return targets.some((g: Data) => (!otherCandidates || r.report.compare?.groups?.some((c: Data) => c.group === g.id && c.eligible && c.beatsControl)) &&
      r.plan.seeds.every((seed: number) => r.runs?.some((run: Data) => run.group === g.id && run.seed === seed && run.state === 'done' && run.evidence === true && !run.error)) &&
      !r.runs?.some((run: Data) => run.group === g.id && (run.error || run.state !== 'done' || run.evidence !== true)));
  }).map((r: Data) => r.n);
}
