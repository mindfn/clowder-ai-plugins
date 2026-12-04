import { randomUUID } from 'node:crypto';
import { groupSkip } from './groups.js';
import { pendingRun } from './quick.js';
import { LIMIT, record } from './store.js';
import type { Data, Experiment } from './types.js';

// Exploration records (DESIGN §0.2 第 6 条): probes, prototypes and results imported from chat, kept outside every cycle.
// They are shown, never measured: comparisons, candidates, tiers, adoption and hypothesis status never read d.explorations.
export const EXPLORATION_OUTCOMES = ['falsified', 'promising', 'needs_validation'];
export const EXPLORATION_LINKS = ['commit', 'branch', 'package', 'report', 'artifact'];
const REVISABLE = ['title', 'change', 'method', 'observations', 'outcome', 'summary', 'links', 'hypothesisId'];
// The console writes as the owner, under the marker every other console record uses.
export const OWNER = '你';
// Actors are cat ids (the host caps them at 160 characters) or the owner marker.
const ACTOR_MAX = 160, REASON_MAX = 400;

export interface Actor { by: string; owner?: boolean; member?: boolean; manager?: boolean }
type Check<T> = { value: T } | { error: string };

const fail = (error: string, status = 400) => ({ error, status });
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
// JSON spells control characters and unpaired surrogates with six bytes; refusing them (tab and line breaks take two) keeps
// every stored character at three serialized bytes at most, which the void reserve below counts on.
const UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const widest = (n: number) => '\u0800'.repeat(n);
// Records live in their own shard (store.ts), never in the one the objective's cycles need, and are never deleted. Every
// active record keeps VOID_ROOM, the most its void can add: the `voided` entry and its revision with the longest timestamp
// (Date.now() is a safe integer), actor and reason. `{"voided":…}` counts two braces where the record gains a comma; the
// revision entry gains a comma it does not count. Growth stops EDIT_ROOM short of the limit; only edits use that room.
const LONGEST_AT = -Number.MAX_SAFE_INTEGER;
export const VOID_ROOM = bytes({ voided: { at: LONGEST_AT, by: widest(ACTOR_MAX), reason: widest(REASON_MAX) } })
  + bytes({ at: LONGEST_AT, by: widest(ACTOR_MAX), fields: ['state'] });
export const EDIT_ROOM = 64 * 1024;

function line(value: unknown, field: string, min: number, max: number): Check<string> {
  const s = typeof value === 'string' ? value.trim() : null;
  if (s === null || s.length < min || s.length > max) return { error: `${field} must be a string of ${min ? `${min}–${max}` : `at most ${max}`} characters` };
  return UNSAFE.test(s) ? { error: `${field} must not contain control characters or unpaired surrogates` } : { value: s };
}

function readings(value: unknown): Check<Data[]> {
  if (!Array.isArray(value) || value.length > 20) return { error: 'observations must be an array of up to 20 { label, value, unit } readings' };
  const out: Data[] = [];
  for (const [i, o] of value.entries()) {
    if (!record(o)) return { error: `observations[${i}] must be an object { label, value, unit }` };
    const label = line(o.label, `observations[${i}].label`, 1, 60);
    if ('error' in label) return label;
    if (typeof o.value !== 'number' || !Number.isFinite(o.value)) return { error: `observations[${i}].value must be a finite number` };
    const unit = o.unit === undefined ? { value: '' } : line(o.unit, `observations[${i}].unit`, 0, 20);
    if ('error' in unit) return unit;
    out.push({ label: label.value, value: o.value, unit: unit.value });
  }
  return { value: out };
}

// Only plain HTTPS links are kept (the export publishes ^https:// links); credentials in a URL never leave the host.
function https(url: string) {
  if (!url.startsWith('https://') || url.length > 2048 || /\s/.test(url) || UNSAFE.test(url)) return false;
  try { const u = new URL(url); return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password; } catch { return false; }
}

function evidence(value: unknown): Check<Data[]> {
  if (!Array.isArray(value) || value.length > 20) return { error: 'links must be an array of up to 20 { kind, title, url } links' };
  const out: Data[] = [];
  for (const [i, l] of value.entries()) {
    if (!record(l)) return { error: `links[${i}] must be an object { kind, title, url }` };
    if (!EXPLORATION_LINKS.includes(l.kind)) return { error: `links[${i}].kind must be one of ${EXPLORATION_LINKS.join(', ')}` };
    const title = line(l.title, `links[${i}].title`, 1, 120);
    if ('error' in title) return title;
    const url = typeof l.url === 'string' ? l.url.trim() : '';
    if (!https(url)) return { error: `links[${i}].url must be an https:// URL of at most 2048 characters without credentials` };
    out.push({ kind: l.kind, title: title.value, url });
  }
  return { value: out };
}

function hypothesis(d: Experiment, value: unknown): Check<string | null> {
  if (value === null || value === '') return { value: null };
  const id = typeof value === 'string' ? value.trim() : '';
  return id && (d.hypotheses || []).some((h: Data) => h.id === id) ? { value: id } : { error: `hypothesisId ${JSON.stringify(value)} is not a hypothesis of this objective` };
}

// A validation names a cycle of this objective and a group of that cycle's plan; repeats collapse.
function validations(d: Experiment, value: unknown): Check<Data[]> {
  if (!Array.isArray(value) || !value.length) return { error: 'validationRefs must be a non-empty array of { cycle, groupId }' };
  const out: Data[] = [];
  for (const [i, ref] of value.entries()) {
    if (!record(ref)) return { error: `validationRefs[${i}] must be an object { cycle, groupId }` };
    const cycle = typeof ref.cycle === 'string' && /^\d+$/.test(ref.cycle.trim()) ? Number(ref.cycle) : ref.cycle;
    const round = Number.isSafeInteger(cycle) && cycle > 0 ? d.rounds.find((r: Data) => r.n === cycle) : undefined;
    if (!round) return { error: `validationRefs[${i}].cycle ${JSON.stringify(ref.cycle)} is not a cycle of this objective` };
    const groupId = typeof ref.groupId === 'string' ? ref.groupId.trim() : '';
    if (!(round.plan?.groups || []).some((g: Data) => g.id === groupId)) return { error: `validationRefs[${i}].groupId ${JSON.stringify(ref.groupId)} is not a group of cycle ${cycle}` };
    if (!out.some((x) => x.cycle === cycle && x.groupId === groupId)) out.push({ cycle, groupId });
  }
  return { value: out };
}

function field(d: Experiment, key: string, value: unknown): Check<unknown> {
  switch (key) {
    case 'title': return line(value, 'title', 1, 120);
    case 'change': return line(value, 'change', 1, 400);
    case 'method': return line(value, 'method', 0, 400);
    case 'summary': return line(value, 'summary', 0, 1000);
    case 'outcome': return EXPLORATION_OUTCOMES.includes(value as string) ? { value } : { error: `outcome must be one of ${EXPLORATION_OUTCOMES.join(', ')}` };
    case 'observations': return readings(value);
    case 'links': return evidence(value);
    default: return hypothesis(d, value);
  }
}

// What the records' shard ({ objective, items }, store.ts) has left once every active record's void is set aside.
const room = (d: Experiment, list: Data[]) => LIMIT - bytes({ objective: d.objective?.id ?? '', items: list }) - list.filter((x) => x.state === 'active').length * VOID_ROOM;

// A change that grows the records must leave `keep` bytes of room; nothing changes when it would not.
function save(d: Experiment, before: Data | undefined, after: Data, keep: number) {
  const list: Data[] = d.explorations || [], next = before ? list.map((x) => x === before ? after : x) : [...list, after];
  if (bytes(after) > (before ? bytes(before) : 0) && room(d, next) < keep) {
    return fail('Exploration records of this objective are at their storage limit; nothing was saved. Void or shorten records to make room', 507);
  }
  d.explorations = next;
  return null;
}

function create(d: Experiment, input: Data, who: Actor, now: number) {
  if (!who.owner && !who.member) return fail('Only objective members may record explorations', 403);
  const v: Data = {};
  for (const key of ['title', 'change', 'outcome', ...REVISABLE.filter((k) => !['title', 'change', 'outcome'].includes(k) && input[k] !== undefined)]) {
    const checked = field(d, key, input[key]);
    if ('error' in checked) return fail(checked.error);
    v[key] = checked.value;
  }
  const refs = input.validationRefs === undefined || Array.isArray(input.validationRefs) && !input.validationRefs.length ? { value: [] } : validations(d, input.validationRefs);
  if ('error' in refs) return fail(refs.error);
  const list: Data[] = d.explorations || [];
  let id: string;
  do id = `exp-${randomUUID().slice(0, 8)}`; while (list.some((x) => x.id === id));
  // Numbers count every record ever made: a voided one keeps its number.
  const x = { id, no: list.reduce((n, e) => Math.max(n, e.no || 0), 0) + 1, hypothesisId: v.hypothesisId ?? null, title: v.title, change: v.change,
    ...(v.method ? { method: v.method } : {}), ...(v.observations?.length ? { observations: v.observations } : {}),
    outcome: v.outcome, summary: v.summary ?? '', links: v.links ?? [], validationRefs: refs.value, state: 'active', created: { at: now, by: who.by }, revisions: [] };
  return save(d, undefined, x, EDIT_ROOM) || { ok: true, exploration: structuredClone(x) };
}

function revise(d: Experiment, x: Data, input: Data, who: Actor, now: number) {
  const fields = REVISABLE.filter((k) => input[k] !== undefined);
  if (!fields.length) return fail(`Provide at least one of ${REVISABLE.join(', ')} to revise`);
  const next = structuredClone(x);
  for (const key of fields) {
    const checked = field(d, key, input[key]);
    if ('error' in checked) return fail(checked.error);
    // An empty method or reading list means the record has none, as when it was recorded without them.
    if (key === 'method' && !checked.value || key === 'observations' && !(checked.value as Data[]).length) delete next[key];
    else next[key] = checked.value;
  }
  const changed = fields.filter((k) => JSON.stringify(x[k]) !== JSON.stringify(next[k]));
  if (!changed.length) return { ok: true, exploration: structuredClone(x), changed };
  // A revision whose content does not grow only adds its audit entry and may use the edit room.
  const grows = bytes({ ...next, revisions: x.revisions }) > bytes(x);
  next.revisions.push({ at: now, by: who.by, fields: changed });
  return save(d, x, next, grows ? EDIT_ROOM : 0) || { ok: true, exploration: structuredClone(next), changed };
}

// record / revise / void / link with one set of checks for the console (owner) and rsi_explore (members and the manager).
export function exploration(d: Experiment, action: unknown, input: Data, who: Actor, now: number): Data {
  if (typeof who.by !== 'string' || !who.by || who.by.length > ACTOR_MAX || UNSAFE.test(who.by)) return fail(`Actor id must be 1–${ACTOR_MAX} characters without control characters`);
  if (action === 'record') return create(d, input, who, now);
  if (!['revise', 'void', 'link'].includes(action as string)) return fail(`Unknown exploration op ${JSON.stringify(action)}; use record, revise, void or link`);
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id) return fail(`Provide the id of the exploration to ${action}`);
  const list: Data[] = d.explorations || [], x = list.find((e) => e.id === id);
  if (!x) return fail(`Exploration ${JSON.stringify(id)} not found`, 404);
  if (!who.owner && !who.manager && x.created.by !== who.by) return fail('Only the author, the objective owner or the delegated manager may change this exploration', 403);
  if (x.state === 'voided') return fail(`Exploration ${x.no} is voided and can no longer change`, 409);
  if (action === 'revise') return revise(d, x, input, who, now);
  if (action === 'void') {
    const reason = line(input.reason, 'reason', 1, REASON_MAX);
    if ('error' in reason) return fail(reason.error);
    // A void spends the room its record kept for it.
    const next: Data = { ...structuredClone(x), state: 'voided', voided: { at: now, by: who.by, reason: reason.value } };
    next.revisions.push({ at: now, by: who.by, fields: ['state'] });
    d.explorations = list.map((e) => e === x ? next : e);
    return { ok: true, exploration: structuredClone(next) };
  }
  const refs = validations(d, input.validationRefs);
  if ('error' in refs) return fail(refs.error);
  const added = refs.value.filter((r) => !x.validationRefs.some((e: Data) => e.cycle === r.cycle && e.groupId === r.groupId));
  if (!added.length) return { ok: true, exploration: structuredClone(x), added: 0 };
  const next = structuredClone(x);
  next.validationRefs.push(...added);
  next.revisions.push({ at: now, by: who.by, fields: ['validationRefs'] });
  return save(d, x, next, EDIT_ROOM) || { ok: true, exploration: structuredClone(next), added: added.length };
}

// What status and the hypothesis pool list: the record's number, claim and state; its readings stay on its own page.
export const explorationBrief = (x: Data) => ({ id: x.id, no: x.no, title: x.title, outcome: x.outcome, state: x.state });

// What the records say about a group linked to validate a probe, at this moment; the link names that group and proves nothing.
// The cycle comes first: an interrupted one resumes the group unless its runs are all done, an aborted one stopped it, and only
// a run in progress in a running cycle is running.
export function validationState(round: Data | undefined, group: string): string {
  const runs: Data[] = (round?.runs || []).filter((run: Data) => run.group === group);
  const done = runs.length > 0 && runs.every((run) => run.state === 'done');
  if (round && groupSkip(round, group)) return 'skipped';
  if (round?.state === 'interrupted' && !done) return 'interrupted';
  if (round?.state === 'aborting' || round?.state === 'aborted') return 'aborted';
  if (round?.state === 'running' && runs.some((run) => run.state === 'running')) return 'running';
  if (done) return 'done';
  if (!runs.length || runs.some((run) => pendingRun(run) || run.state === 'waitingQuick')) return 'queued';
  return runs.some((run) => run.state === 'failed') ? 'failed' : 'cancelled';
}
