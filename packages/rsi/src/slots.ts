import { roundMetrics } from './compare.js';
import { activeGroups, activeRuns } from './groups.js';
import { fingerprint } from './parameters.js';
import { record, text } from './store.js';
import { sliceGuardsPass } from './tiers.js';
import type { Data, Experiment } from './types.js';

// A resource pool lets one cycle use several devices of one machine at once:
// policy.slots = { key, pool, formal?, machine? }. The plugin assigns pool entries
// to runs, writes them to config[key] and records them on run.slot.
export type Card = number | string;
const PROTOCOL_KEYS = ['seed', 'tier', 'reservedSeeds', 'pairedPlan'];
const PAIRED_ORDERS = ['interleaved', 'balanced'];
const SLOT_FIELDS = ['key', 'pool', 'formal', 'machine'];

const validCard = (card: unknown): card is Card =>
  Number.isSafeInteger(card) && (card as number) >= 0 || typeof card === 'string' && /^[\w.:-]{1,32}$/.test(card);
export const cardKey = (card: Card) => JSON.stringify(card);
export function sameCards(a: Card[] = [], b: Card[] = []): boolean {
  const left = new Set(a.map(cardKey)), right = new Set(b.map(cardKey));
  return left.size === a.length && right.size === b.length && left.size === right.size && [...left].every(card => right.has(card));
}

export function validateSlots(value: unknown): string | null {
  if (value === null) return null;
  if (!record(value)) return 'slots must be { key, pool, formal?, machine? } or null';
  if (Object.keys(value).some(field => !SLOT_FIELDS.includes(field))) return `slots accepts only ${SLOT_FIELDS.join(', ')}; the A/A record is computed by the plugin`;
  if (!text(value.key) || !/^[A-Za-z_][\w.-]{0,63}$/.test(value.key.trim()) || PROTOCOL_KEYS.includes(value.key.trim())) {
    return 'slots.key must name the config key that receives the assigned resource (not seed, tier, reservedSeeds or pairedPlan)';
  }
  if (!Array.isArray(value.pool) || !value.pool.length || value.pool.length > 64 || !value.pool.every(validCard)
    || new Set(value.pool.map(cardKey)).size !== value.pool.length) return 'slots.pool must list 1–64 distinct resources (non-negative integers or short names)';
  if (value.formal !== undefined && !['serial', 'parallel'].includes(value.formal)) return 'slots.formal must be serial or parallel';
  if (value.machine !== undefined && (!text(value.machine) || value.machine.trim().length > 80)) return 'slots.machine must be a short machine label';
  return null;
}

// The A/A record survives edits that keep its pool and machine; aaValid decides whether it still applies.
export function storeSlots(d: Experiment, value: Data | null) {
  if (value === null) { delete d.policy.slots; return; }
  const previous = d.policy.slots;
  d.policy.slots = { key: value.key.trim(), pool: [...value.pool], formal: value.formal || 'serial',
    ...(text(value.machine) ? { machine: value.machine.trim() } : {}), ...(previous?.aa ? { aa: previous.aa } : {}) };
}

export function aaValid(slots: Data | undefined): boolean {
  const aa = slots?.aa;
  return !!aa?.pass && aa.key === slots!.key && sameCards(aa.pool, slots!.pool) && (aa.machine ?? null) === (slots!.machine ?? null);
}

// The executor reports when it measured, in milliseconds of the measuring machine, beside the result it measured.
export function measurementWindow(value: unknown): { start: number; end: number } | undefined {
  return record(value) && Number.isFinite(value.start) && Number.isFinite(value.end) && value.end > value.start
    ? { start: value.start, end: value.end } : undefined;
}

// A group runs its version's variables with its own on top, as the executor's config does.
const effectiveVars = (d: Experiment, group: Data) => fingerprint({ ...d.versions.find((v: Data) => v.id === group.version)?.vars, ...(group.vars || {}) });

export const groupNeed = (group: Data | undefined): number => Number.isSafeInteger(group?.slots) && group!.slots >= 1 ? group!.slots : 1;

// Frozen into the plan when a cycle starts. Formal runs share the machine only after
// a valid A/A record, and never when the plan pairs runs in time.
export function slotPolicy(d: Experiment, plan: Data): Data | undefined {
  const slots = d.policy.slots;
  if (!slots) return undefined;
  const calibration = ['solo', 'parallel'].includes(plan.slotsAA) ? plan.slotsAA : undefined;
  const paired = PAIRED_ORDERS.includes(plan.order);
  const parallel = !paired && (calibration ? calibration === 'parallel' : slots.formal === 'parallel' && aaValid(slots));
  return { key: slots.key, pool: [...slots.pool], ...(slots.machine ? { machine: slots.machine } : {}), formal: parallel ? 'parallel' : 'serial',
    declared: slots.formal || 'serial', aa: aaValid(slots), ...(paired ? { paired: true } : {}), ...(calibration ? { calibration } : {}) };
}

export function slotPlanIssue(d: Experiment, plan: Data): string | null {
  const slots = d.policy.slots;
  if (plan.slotsAA !== undefined) {
    if (!['solo', 'parallel'].includes(plan.slotsAA)) return 'slotsAA must be solo or parallel';
    if (!slots) return 'Declare policy.slots before an A/A cycle';
    if (PAIRED_ORDERS.includes(plan.order)) return 'An A/A cycle cannot use a paired run order';
    const versions = new Set(plan.groups.map((group: Data) => group.version)), configs = new Set(plan.groups.map((group: Data) => effectiveVars(d, group)));
    if (versions.size !== 1 || configs.size !== 1 || !versions.has(d.objective.currentVersion)) return 'Every A/A group must run the current version with the same variables';
    if (plan.groups.some((group: Data) => groupNeed(group) !== 1)) return 'Each A/A group uses exactly one device';
    if (plan.slotsAA === 'parallel' && plan.groups.length < 2) return 'The parallel A/A cycle needs one group per card';
  }
  if (slots) {
    const wide = plan.groups.find((group: Data) => groupNeed(group) > slots.pool.length);
    if (wide) return `Group ${wide.id} needs ${groupNeed(wide)} resources but the pool has ${slots.pool.length}`;
  }
  return null;
}

// A config receives one resource as a value and several as a list.
export const slotValue = (cards: Card[]) => cards.length === 1 ? cards[0] : [...cards];

export function maxConcurrency(runs: Data[]): number {
  const events = runs.filter(run => Number.isFinite(run.start) && Number.isFinite(run.end))
    .flatMap(run => [[run.start, 1], [run.end, -1]] as [number, number][])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let current = 0, max = 0;
  for (const [, delta] of events) { current += delta; max = Math.max(max, current); }
  return max;
}

// Periods in which every listed device has a measurement window open. Ends are applied before starts at one instant.
export function fullPoolPeriods(windows: { card: string; start: number; end: number }[], cards: string[]): [number, number][] {
  const events = windows.flatMap(w => [[w.start, 1, w.card], [w.end, -1, w.card]] as [number, number, string][]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const open = new Map<string, number>(), periods: [number, number][] = [];
  const all = () => cards.every(card => (open.get(card) || 0) > 0);
  let since: number | undefined;
  for (const [at, step, card] of events) {
    const before = all();
    open.set(card, (open.get(card) || 0) + step);
    const after = all();
    if (!before && after) since = at;
    if (before && !after && since !== undefined) { if (at > since) periods.push([since, at]); since = undefined; }
  }
  return periods;
}

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const sd = (values: number[]) => {
  if (values.length < 2) return 0;
  const m = mean(values);
  return Math.sqrt(values.reduce((sum, v) => sum + (v - m) ** 2, 0) / (values.length - 1));
};

// The A/A verdict is computed from the two recorded cycles, never entered by hand. Both cycles ran on the
// current machine and pool, one device per measurement, with one recorded execution fingerprint throughout.
export function recordAA(d: Experiment, input: Data, by: string, now: number): Data {
  const slots = d.policy.slots;
  if (!slots) return { error: 'Declare policy.slots before recording A/A', status: 409 };
  const solo = d.rounds.find((r: Data) => r.n === Number(input.soloCycle)), parallel = d.rounds.find((r: Data) => r.n === Number(input.parallelCycle));
  if (!solo || !parallel || solo === parallel) return { error: 'Provide two different cycles: soloCycle and parallelCycle', status: 404 };
  for (const [round, mode] of [[solo, 'solo'], [parallel, 'parallel']] as [Data, string][]) {
    const frozen = round.plan?.slotPolicy;
    if (frozen?.calibration !== mode) return { error: `Cycle ${round.n} did not run as the ${mode} A/A cycle`, status: 409 };
    if (round.state !== 'done' || round.aborted) return { error: `Cycle ${round.n} has not finished`, status: 409 };
    if (frozen.key !== slots.key || !sameCards(frozen.pool, slots.pool) || (frozen.machine ?? null) !== (slots.machine ?? null)) {
      return { error: `Cycle ${round.n} ran with another machine, pool or resource key than the current pool`, status: 409 };
    }
  }
  const groups = [...activeGroups(solo), ...activeGroups(parallel)];
  if (new Set(groups.map(group => group.version)).size !== 1 || new Set(groups.map(group => effectiveVars(d, group))).size !== 1) {
    return { error: 'Both A/A cycles must measure the same version with the same variables', status: 409 };
  }
  const scale = roundMetrics(d, parallel), lead = scale.items.find((metric: Data) => !metric.guard);
  if (!lead) return { error: 'The scale has no main metric', status: 409 };
  if (roundMetrics(d, solo).version !== scale.version) return { error: 'Both A/A cycles must use the same scale', status: 409 };
  const value = (run: Data) => run.metrics?.[lead.id];
  const measured = (run: Data) => run.state === 'done' && !run.error && typeof value(run) === 'number' && Number.isFinite(value(run));
  const soloRuns = activeRuns(solo), parallelRuns = activeRuns(parallel);
  if (soloRuns.filter(measured).length < 2 || !soloRuns.every(measured)) return { error: 'The solo A/A cycle needs at least two completed measurements', status: 409 };
  if (!parallelRuns.length || !parallelRuns.every(measured)) return { error: 'Every run of the parallel A/A cycle must complete', status: 409 };
  // What actually ran, not what was planned: config with one-cycle values, checkout and measurement chain.
  const identity = (run: Data) => run.parameters?.format === 3 && run.parameters.revision !== undefined
    ? JSON.stringify(['definition', 'resources', 'effective', 'revision', 'measurement'].map(field => run.parameters[field])) : null;
  const identities = new Set([...soloRuns, ...parallelRuns].map(identity));
  if (identities.has(null) || identities.size !== 1) return { error: 'Both A/A cycles must run the same recorded configuration, checkout and measurement', status: 409 };
  // Lane lifetimes include preparation, queueing and collection; only the executor's own windows show when it measured.
  if (![...soloRuns, ...parallelRuns].every(run => measurementWindow(run.window))) {
    return { error: 'A/A needs the measurement window the executor reports with every result (window: {start, end} in milliseconds of the measuring machine)', status: 409 };
  }
  const single = (run: Data) => Array.isArray(run.slot) && run.slot.length === 1;
  if (!soloRuns.every(single) || new Set(soloRuns.map(run => cardKey(run.slot[0]))).size !== 1 || maxConcurrency(soloRuns.map(run => run.window)) !== 1) {
    return { error: 'The solo A/A cycle must measure one run at a time on one device', status: 409 };
  }
  if (!parallelRuns.every(single)) return { error: 'Each parallel A/A measurement must use exactly one device', status: 409 };
  const byCard = new Map<string, number[]>();
  for (const run of parallelRuns) byCard.set(cardKey(run.slot[0]), [...(byCard.get(cardKey(run.slot[0])) || []), value(run)]);
  if (!sameCards([...byCard.keys()].map(card => JSON.parse(card)), slots.pool)) return { error: 'Every device of the pool needs its own parallel A/A measurement', status: 409 };
  // Pairwise overlaps can be stitched together without the whole pool ever measuring at once,
  // so each measurement is held against the periods when every device of the pool was measuring.
  const windows = parallelRuns.map(run => ({ card: cardKey(run.slot[0]), start: run.window.start, end: run.window.end }));
  const together = fullPoolPeriods(windows, slots.pool.map(cardKey));
  const apart = windows.find(own => together.reduce((sum, [from, to]) => sum + Math.max(0, Math.min(own.end, to) - Math.max(own.start, from)), 0) < 0.5 * (own.end - own.start));
  if (apart) return { error: 'Each parallel A/A measurement must spend at least half of its window while every device of the pool is measuring', status: 409 };
  const baseline = soloRuns.map(value), soloMean = mean(baseline), soloSd = sd(baseline);
  const threshold = Math.max(0.03 * Math.abs(soloMean), 2 * soloSd);
  const cards = [...byCard].map(([card, values]) => {
    const average = mean(values), deviation = average - soloMean;
    return { slot: [JSON.parse(card)], mean: average, deviation, within: Math.abs(deviation) <= threshold };
  });
  const guards = scale.items.filter((metric: Data) => metric.guard && typeof metric.threshold === 'number');
  const guardsPass = parallelRuns.every(run => guards.every((metric: Data) => {
    const v = run.metrics?.[metric.id];
    return typeof v === 'number' && Number.isFinite(v) && (metric.dir === 'up' ? v >= metric.threshold : v <= metric.threshold);
  })) && sliceGuardsPass(scale, parallel);
  const pass = cards.every(card => card.within) && guardsPass;
  const machine = parallel.plan.slotPolicy.machine;
  slots.aa = { soloCycle: solo.n, parallelCycle: parallel.n, pass, pool: [...slots.pool], key: slots.key, ...(machine ? { machine } : {}),
    metric: lead.id, soloMean, soloSd, threshold, cards, guards: guardsPass, at: now, by };
  return { ok: true, aa: slots.aa };
}

// Console text. Both languages are prepared here; the locale picks one.
const localize = (zh: string, en: string) => ({ t: 'rsi.tables.localized', args: [zh, en] });
// A run shows what was written to its config, which reads the same in every language.
export const slotText = (slot: unknown, key: unknown) => Array.isArray(slot) && slot.length && typeof key === 'string' ? `${key}=${slot.join(',')}` : '';

export function frozenPoolText(policy: Data | undefined) {
  if (!policy) return null;
  const mode = policy.calibration ? (policy.calibration === 'solo' ? ['A/A 单卡周期', 'A/A solo cycle'] : ['A/A 并发周期', 'A/A parallel cycle'])
    : policy.formal === 'parallel' ? ['正式运行并发', 'Formal runs in parallel']
    : policy.paired ? ['成对顺序，正式运行逐个', 'Paired order, formal runs one at a time']
    : policy.declared === 'parallel' ? ['正式运行逐个（A/A 未通过）', 'Formal runs one at a time (no valid A/A)'] : ['正式运行逐个', 'Formal runs one at a time'];
  return localize(`${policy.key} ← ${policy.pool.join(', ')} · ${mode[0]}`, `${policy.key} ← ${policy.pool.join(', ')} · ${mode[1]}`);
}

export function poolStatusText(slots: Data | undefined) {
  if (!slots) return null;
  const aa = slots.aa, valid = aaValid(slots);
  const cycles = aa ? `${aa.soloCycle}、${aa.parallelCycle}` : '', cyclesEn = aa ? `${aa.soloCycle}, ${aa.parallelCycle}` : '';
  const state = !aa ? ['A/A 未登记', 'A/A not recorded'] : valid ? [`A/A 通过（第 ${cycles} 周期）`, `A/A passed (cycles ${cyclesEn})`]
    : aa.pass ? ['A/A 已失效：资源池、资源键或机器已变', 'A/A lapsed: the pool, resource key or machine changed'] : [`A/A 未通过（第 ${cycles} 周期）`, `A/A failed (cycles ${cyclesEn})`];
  const formal = slots.formal !== 'parallel' ? ['正式运行逐个', 'Formal runs one at a time']
    : valid ? ['正式运行并发', 'Formal runs in parallel'] : ['正式运行逐个，待 A/A 通过', 'Formal runs one at a time until A/A passes'];
  const where = `${slots.key} ← ${slots.pool.join(', ')}${slots.machine ? ` @ ${slots.machine}` : ''}`;
  return localize(`${where} · ${formal[0]} · ${state[0]}`, `${where} · ${formal[1]} · ${state[1]}`);
}
