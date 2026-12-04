import { groupSkip } from './groups.js';
import { gatedCompare } from './workload.js';
import { explorationBrief } from './explorations.js';
import { randomUUID } from 'node:crypto';
import { record, text } from './store.js';
import type { Data, Experiment } from './types.js';

export type HypothesisRef = { kind: 'external'; url: string; label?: string }
  | { kind: 'experiment'; cycle: number; group?: string };

const noteFields = { category: 120, method: 300, source: 600, summary: 240, rejectionReason: 600 } as const;

export function hypothesisFieldsIssue(d: Experiment, input: Data, concludingCycle?: number): string | null {
  for (const [key, limit] of Object.entries(noteFields)) {
    if (input[key] !== undefined && (typeof input[key] !== 'string' || input[key].length > limit)) return `${key} must be a string of up to ${limit} characters`;
  }
  if (input.refs === undefined) return null;
  if (!Array.isArray(input.refs) || input.refs.length > 20) return 'refs must be an array of up to 20 references';
  for (const ref of input.refs) {
    if (!record(ref)) return 'Invalid hypothesis reference';
    if (ref.kind === 'external' && text(ref.url) && ref.url.length <= 2048 && /^https?:\/\/[^\s]+$/i.test(ref.url)
        && (ref.label === undefined || (typeof ref.label === 'string' && ref.label.length <= 240))) continue;
    if (ref.kind === 'experiment' && Number.isSafeInteger(ref.cycle) && ref.cycle > 0) {
      const round = d.rounds.find((r: Data) => r.n === ref.cycle);
      if (round && (round.report || round.n === concludingCycle)
          && (ref.group === undefined || round.plan?.groups.some((g: Data) => g.id === ref.group))) continue;
    }
    return 'Provide a valid HTTP(S) source or a known experiment conclusion and group';
  }
  return null;
}

export function hypothesisFields(input: Data): Data {
  const fields = Object.fromEntries(Object.keys(noteFields).filter(key => input[key] !== undefined).map(key => [key, input[key].trim()]));
  if (input.refs !== undefined) fields.refs = input.refs.map((ref: HypothesisRef) => ref.kind === 'external'
    ? { kind: ref.kind, url: ref.url, ...(ref.label ? { label: ref.label } : {}) }
    : { kind: ref.kind, cycle: ref.cycle, ...(ref.group ? { group: ref.group } : {}) });
  return fields;
}

function poolFields(input: Data): Data {
  const { source, ...fields } = hypothesisFields(input);
  return { ...fields, ...(source !== undefined ? { methodSource: source } : {}) };
}

export function experimentConclusion(round: Data, groupId?: string) {
  const group = groupId ? round.plan?.groups?.find((g: Data) => g.id === groupId) : null;
  const skipped = groupId ? groupSkip(round, groupId) : undefined;
  const result = groupId && !skipped ? gatedCompare(round)?.groups?.find((g: Data) => g.group === groupId) : null;
  const matrix = groupId && !skipped ? (round.report?.matrix || []).filter((m: Data) => m.group === groupId) : [];
  return {
    cycle: round.n, group: groupId ?? null, label: group?.label ?? null, version: group?.version ?? round.version ?? null,
    tier: round.tier ?? round.plan?.tier ?? null, scenario: round.scenario ?? round.plan?.scenario ?? null,
    state: skipped ? 'skipped' : round.state, ...(skipped ? { skipped } : {}), verdict: skipped ? null : round.report?.verdict ?? null,
    disposition: skipped ? null : round.report?.disposition ?? null, headline: skipped ? null : round.report?.headline ?? null,
    rejectionReason: skipped ? null : round.report?.rejectionReason ?? null,
    groupResult: result ? { eligible: !!result.eligible, beatsControl: !!result.beatsControl } : null,
    metrics: matrix.map((m: Data) => ({ id: m.metric, mean: m.mean, spread: m.spread ?? null })),
  };
}

export function collectHypotheses(d: Experiment, round: Data, now: number) {
  for (const direction of round.report?.directions || []) {
    if (!['code', 'variable'].includes(direction.kind)) continue;
    const pool: Data[] = d.hypotheses ||= [];
    if (pool.some((h) => h.source.kind === 'direction' && h.source.cycle === round.n && h.source.directionId === direction.id && h.source.member === direction.by)) continue;
    pool.push({ id: `h-${randomUUID()}`, title: direction.title,
      source: { kind: 'direction', cycle: round.n, directionId: direction.id, member: direction.by },
      ...((direction.baseVersion || round.version) ? { baseVersion: direction.baseVersion || round.version } : {}),
      ...(round.hypothesisIds?.length === 1 ? { parentHypothesisId: round.hypothesisIds[0] } : {}),
      ...(round.decision ? { selection: { state: round.decision.pick === 'direction' && round.decision.directionId === direction.id ? 'selected' : 'declined', cycle: round.n, by: round.decision.by, at: round.decision.at || now } } : {}),
      ...poolFields(direction), note: direction.why, createdAt: now });
  }
}

// Decisions affect future plans, never infer associations for completed history.
export function decideHypotheses(d: Experiment, round: Data, now: number): string[] {
  collectHypotheses(d, round, now);
  const decision = round.decision;
  const direction = decision.pick === 'direction' ? round.report?.directions?.find((x: Data) => x.id === decision.directionId) : undefined;
  const selected = direction && (d.hypotheses || []).find((h: Data) => !h.archived && h.source.kind === 'direction' && h.source.cycle === round.n && h.source.directionId === direction.id && h.source.member === direction.by);
  for (const h of d.hypotheses || []) if (h.source.kind === 'direction' && h.source.cycle === round.n) {
    h.selection = { state: h === selected ? 'selected' : 'declined', cycle: round.n, by: decision.by, at: decision.at || now };
  }
  const ids = selected ? [selected.id] : decision.pick === 'same' ? [...(round.hypothesisIds || round.plan?.hypothesisIds || [])].filter(id => (d.hypotheses || []).some((h: Data) => h.id === id && !h.archived)) : [];
  decision.hypothesisIds = ids;
  return ids;
}

export function editHypothesis(d: Experiment, input: Data, by: string, now: number): Data {
  // Console form values are text; native tools use the typed object directly.
  input = { ...input };
  if (input.scenariosText !== undefined) {
    if (typeof input.scenariosText !== 'string') return { error: 'Invalid scenarios', status: 400 };
    input.scenarios = input.scenariosText.split(',').map((s: string) => s.trim()).filter(Boolean);
  }
  if (['cards','minutes','cardHours'].some((k) => input[k] !== undefined)) {
    const budget: Data = {};
    for (const k of ['cards','minutes','cardHours']) if (input[k] !== undefined && input[k] !== '') budget[k] = Number(input[k]);
    input.budget = Object.keys(budget).length ? budget : null;
  }
  if (input.hypothesisId === '') delete input.hypothesisId;
  const existing = input.hypothesisId === undefined ? undefined : (d.hypotheses || []).find((h: Data) => h.id === input.hypothesisId);
  if (input.hypothesisId !== undefined && !existing) return { error: 'Hypothesis not found', status: 404 };
  if ((!existing || input.title !== undefined) && (!text(input.title) || input.title.trim().length > 240)) return { error: 'Provide a hypothesis title of 1–240 characters', status: 400 };
  if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 2000)) return { error: 'note must be a string of up to 2000 characters', status: 400 };
  if (input.archived !== undefined && typeof input.archived !== 'boolean') return { error: 'archived must be a boolean', status: 400 };
  if (input.scenarios !== undefined && (!Array.isArray(input.scenarios) || input.scenarios.some((s: unknown) => !text(s)) || new Set(input.scenarios).size !== input.scenarios.length)) return { error: 'scenarios must be distinct non-empty strings', status: 400 };
  if (input.budget !== undefined && input.budget !== null && (!record(input.budget) || Object.entries(input.budget).some(([k,v]) => !['cards','minutes','cardHours'].includes(k) || typeof v !== 'number' || !Number.isFinite(v) || v < 0))) return { error: 'budget accepts non-negative finite cards/minutes/cardHours', status: 400 };
  const issue = hypothesisFieldsIssue(d, input);
  if (issue) return { error: issue, status: 400 };
  const h = existing || { id: `h-${randomUUID()}`, source: { kind: 'manual', by }, createdAt: now };
  for (const k of ['title', 'note', 'scenarios', 'budget', 'archived']) if (input[k] !== undefined) h[k] = structuredClone(k === 'title' ? input[k].trim() : input[k]);
  Object.assign(h, poolFields(input));
  if (!existing) (d.hypotheses ||= []).push(h);
  return { ok: true, hypothesisId: h.id };
}

export function hypothesisViews(d: Experiment): Data[] {
  return (d.hypotheses || []).map((h: Data) => {
    const rounds: Data[] = d.rounds.filter((r: Data) => r.hypothesisIds?.includes(h.id));
    const latest = rounds.at(-1);
    const status = h.archived ? 'archived' : !latest ? (h.selection?.state === 'declined' ? 'declined' : h.selection?.state === 'selected' ? 'selected' : 'untested')
      : ['running','evaluating','interrupted','aborting'].includes(latest.state) ? 'working'
      : latest.aborted?.reason === 'env' || latest.runs.some((r: Data) => r.error?.kind === 'env') ? 'blocked'
      : latest.report?.disposition === 'dead_end' || ['rollback','sunset'].includes(latest.report?.verdict) ? 'negative'
      : latest.aborted || !latest.report || latest.report.verdict === 'insufficient' ? 'incomplete'
      : gatedCompare(latest)?.groups?.some((g: Data) => g.beatsControl) ? 'positive' : 'tested';
    const refs: HypothesisRef[] = h.refs || [];
    const linked = refs.map(ref => {
      if (ref.kind === 'external') return ref;
      const round = d.rounds.find((r: Data) => r.n === ref.cycle);
      return { ...ref, conclusion: round ? experimentConclusion(round, ref.group) : null };
    });
    const conclusions = rounds.filter(r => r.report && !refs.some(ref => ref.kind === 'experiment' && ref.cycle === r.n))
      .map(r => ({ kind: 'experiment', cycle: r.n, conclusion: experimentConclusion(r) }));
    return { ...h, referenceViews: [...linked, ...conclusions], scenariosText: (h.scenarios || []).join(', '), status, cycles: rounds.map((r: Data) => r.n), latestCycle: latest?.n ?? null,
      versions: d.versions.filter((v: Data) => v.hypothesisId === h.id).map((v: Data) => v.id),
      // Listed under the hypothesis for context only; the status above is derived from cycles alone.
      explorations: (d.explorations || []).filter((x: Data) => x.hypothesisId === h.id).map(explorationBrief) };
  });
}

export function planAssociations(d: Experiment, plan: Data): string | null {
  if (plan.scenario !== undefined && !text(plan.scenario)) return 'scenario must be a non-empty string';
  if (plan.scenario && d.policy.scenarios?.length && !d.policy.scenarios.includes(plan.scenario)) return 'scenario is not in the experiment specification';
  if (plan.hypothesisIds !== undefined && (!Array.isArray(plan.hypothesisIds) || new Set(plan.hypothesisIds).size !== plan.hypothesisIds.length || plan.hypothesisIds.some((id: unknown) => !(d.hypotheses || []).some((h: Data) => h.id === id && !h.archived)))) return 'hypothesisIds must reference distinct active hypotheses';
  return null;
}

export function hypothesisRefreshState(refresh: Data | undefined, now: number): string {
  if (refresh?.state === 'pending' && now - refresh.requestedAt >= 10 * 60_000) return 'stale';
  return refresh?.state || 'idle';
}

export function hypothesisBatchIssue(d: Experiment, value: unknown): string | null {
  if (!Array.isArray(value) || value.length > 24 || Buffer.byteLength(JSON.stringify(value)) > 24 * 1024)
    return 'hypotheses must contain up to 24 entries and fit within 24 KiB';
  const seen = new Set<string>();
  for (const item of value) {
    if (!record(item) || !text(item.key) || !/^[a-z0-9][a-z0-9._-]{0,119}$/.test(item.key)
        || seen.has(item.key) || !text(item.title) || item.title.trim().length > 240 || !text(item.summary))
      return 'Each hypothesis needs a unique stable key, title (up to 240 characters), and one-line summary';
    const issue = hypothesisFieldsIssue(d, item);
    if (issue) return issue;
    if (/\r|\n/.test(item.summary)) return 'Hypothesis summary must be one line';
    seen.add(item.key);
  }
  return null;
}

const comparableTitle = (title: string) => title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

export function importHypotheses(d: Experiment, entries: Data[], by: string, now: number, via: 'initialization' | 'refresh') {
  const pool: Data[] = d.hypotheses ||= [];
  let added = 0, updated = 0;
  for (const item of entries) {
    const fields = poolFields(item);
    const title = item.title.trim(), titleKey = comparableTitle(title);
    const existing = pool.find(h => h.importKey === item.key || comparableTitle(h.title) === titleKey);
    if (!existing) {
      pool.push({ id: `h-${randomUUID()}`, title, importKey: item.key, source: { kind: 'prepared', by, via }, createdAt: now, ...fields });
      added++;
      continue;
    }
    // Keep owner edits, archive state and the original provenance. Add missing detail and new references only.
    const patch: Data = {};
    for (const key of ['category', 'method', 'methodSource', 'summary', 'rejectionReason'])
      if (!existing[key] && fields[key]) patch[key] = fields[key];
    if (fields.refs?.length) {
      const refKey = (ref: HypothesisRef) => ref.kind === 'external' ? ref.url : `cycle:${ref.cycle}:${ref.group || ''}`;
      const refs = new Map((existing.refs || []).map((ref: HypothesisRef) => [refKey(ref), ref]));
      for (const ref of fields.refs) if (refs.size < 20 && !refs.has(refKey(ref))) refs.set(refKey(ref), ref);
      if (refs.size > (existing.refs?.length || 0)) patch.refs = [...refs.values()];
    }
    if (!existing.importKey) patch.importKey = item.key;
    if (Object.keys(patch).length) { Object.assign(existing, patch); updated++; }
  }
  return { added, updated };
}
