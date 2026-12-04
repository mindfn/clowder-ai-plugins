import { freezeOriginalReport, recordAdoption } from './export-projection.js';
import { activeGroups, activeRuns, canSkipGroup, controlSkipped, executedGroups, groupSkip, isAppendedUnpaired, isReusedGroup, markGroupSkipped, skippedRerunGroups, stripAppendedGroups } from './groups.js';
import { candidateSourceIssue, gateCompare, workloadChange, workloadOf } from './workload.js';
import { armIdentity, armOf, ensureArms, freezeGroups, reuseIssue } from './arms.js';
import { resourceKeys, scientific } from './parameters.js';
import { adoptedVars, adoptionConfigIssue } from './promotion.js';
import { executionRuns, pendingRun, quickRuns, validQuick } from './quick.js';
import { parseDataBlocks } from './structured-data.js';
import { championVsBaseline, groupUsesVersionDefaults, validComparisonScope } from './baseline.js';
import { collectHypotheses, decideHypotheses, hypothesisFields, hypothesisFieldsIssue, hypothesisViews, planAssociations } from './hypotheses.js';
import { tierBlocker, tierEvidence, tierOf, tiersOf, screeningRound } from './tiers.js';
import { progress } from './progress.js';
import { AUTO, clipTitle, enqueue, kick, mention, message, prepSettled, REPAIR_DEFAULT, STOP_TARGET, syncObjective } from './init.js';
import { formatComparisonMarkdown, roundMetrics, roundMetricVersion, sliceMatrix } from './compare.js';
import { currentDeliveryJudgment, deliveryJudgment } from './delivery.js';
import { insideWindow, windowEnd, windowStart } from './schedule.js';
import { groupNeed, slotPlanIssue, slotPolicy } from './slots.js';
import { cycleResult, record, text } from './store.js';
import { inheritExecutionRevision } from './versions.js';
import { buildSideBySide, confirmationConditionIssue, evaluateQuestions, normalizeQuestions, questionReferenceIssue, validGroupNotes, validQuestions } from './questions.js';
import type { Data, Experiment, RsiState } from './types.js';

export const RUN_ORDERS = ['grouped', 'interleaved', 'balanced'] as const;
export type RunOrder = (typeof RUN_ORDERS)[number];

export function validOrder(order: unknown): order is RunOrder {
  return typeof order === 'string' && (RUN_ORDERS as readonly string[]).includes(order);
}

export function orderedPairs(groups: Data[], seeds: number[], order?: RunOrder): { group: Data; seed: number }[] {
  if (order === 'interleaved') {
    return seeds.flatMap((seed) => groups.map((group) => ({ group, seed })));
  }
  if (order === 'balanced') {
    return seeds.flatMap((seed, idx) => (idx % 2 === 1 ? [...groups].reverse() : groups).map((group) => ({ group, seed })));
  }
  return groups.flatMap((group) => seeds.map((seed) => ({ group, seed })));
}

const validReuseRef = (value: unknown): boolean =>
  value === undefined || (record(value) && Number.isSafeInteger(value.cycle) && value.cycle >= 1 && text(value.group));

export function validPlan(plan: unknown): plan is Data {
  return record(plan) && Array.isArray(plan.groups) && plan.groups.length > 0 && Array.isArray(plan.seeds) && plan.seeds.length > 0
    && plan.seeds.every((s: unknown) => Number.isSafeInteger(s) && Number(s) >= 0) && new Set(plan.seeds).size === plan.seeds.length
    && (plan.order === undefined || validOrder(plan.order))
    && validQuick(plan.quick)
    && !parseDataBlocks(plan.dataBlocks).error
    && validComparisonScope(plan.comparison)
    && validQuestions(plan.questions)
    && (plan.workloadVars === undefined || record(plan.workloadVars))
    && (plan.explicitSeeds === undefined || typeof plan.explicitSeeds === 'boolean')
    && (plan.slotsAA === undefined || ['solo', 'parallel'].includes(plan.slotsAA))
    && plan.groups.every((g: unknown) => record(g) && text(g.id) && /^[a-zA-Z0-9_-]+$/.test(g.id) && text(g.label) && record(g.vars ?? g.overrides)
      && (g.role === undefined || g.role === 'baseline') && validComparisonScope(g.comparison)
      && (g.method === undefined || text(g.method) && g.method.trim().length <= 240)
      && validGroupNotes(g.notes)
      && validReuseRef(g.reuse)
      && (g.slots === undefined || Number.isSafeInteger(g.slots) && g.slots >= 1 && g.slots <= 64))
    && plan.groups.some((g: Data) => !g.reuse)
    && new Set(plan.groups.map((g: Data) => g.id)).size === plan.groups.length;
}

export function usedSeeds(d: Experiment): Set<number> {
  return new Set(d.rounds.flatMap((r: Data) => [
    ...(Array.isArray(r.plan?.seeds) ? r.plan.seeds : []),
    ...(Array.isArray(r.plan?.reservedSeeds) ? r.plan.reservedSeeds : []),
  ]));
}

export function explicitSeedIssue(d: Experiment, plan: Data): string | null {
  if (plan.explicitSeeds !== true) return null;
  const history = usedSeeds(d);
  const duplicate = (plan.seeds as number[]).find((seed) => history.has(seed));
  return duplicate === undefined ? null : `Explicit seed ${duplicate} was already used by this objective`;
}

export function reservedSeedIssue(d: Experiment, reserved: unknown, scheduledSeeds: number[]): { code: string; detail: string; message: string } | null {
  if (reserved === undefined) return null;
  if (!Array.isArray(reserved) || reserved.length > 20 || reserved.some((s: unknown) => !Number.isSafeInteger(s) || (s as number) < 0))
    return { code: 'shape', detail: '', message: 'reservedSeeds must be an array of up to 20 non-negative integers' };
  const nums = reserved as number[];
  if (new Set(nums).size !== nums.length) return { code: 'duplicate', detail: '', message: 'reservedSeeds must not contain duplicate seeds' };
  const history = usedSeeds(d);
  const histDup = nums.filter((s) => history.has(s));
  if (histDup.length) return { code: 'history', detail: histDup.join(', '), message: `reservedSeeds overlaps previously used seeds: ${histDup.join(', ')}` };
  const schedSet = new Set(scheduledSeeds);
  const schedDup = nums.filter((s) => schedSet.has(s));
  if (schedDup.length) return { code: 'scheduled', detail: schedDup.join(', '), message: `reservedSeeds must list only extra internal seeds and must not overlap scheduled seeds: ${schedDup.join(', ')}` };
  return null;
}

export function validateReservedSeeds(d: Experiment, reserved: unknown, scheduledSeeds: number[]): string | null {
  return reservedSeedIssue(d, reserved, scheduledSeeds)?.message || null;
}

export function freshSeeds(d: Experiment, count: number): number[] {
  const start = Math.max(0, ...usedSeeds(d)) + 1;
  return Array.from({ length: count }, (_, i) => start + i);
}

export function controlGroup(d: Experiment): Data {
  const version = d.versions.find((v: Data) => v.id === d.objective.currentVersion);
  return { id: 'control', label: '当前版本对照', version: version.id, vars: version.vars || {}, control: true, confirm: false };
}

// A candidate's re-test, first or repeated, runs on the workload it was elected on. The source cycle's
// effective test set, spec and non-resource workload variables are frozen into the plan and both groups inherit them,
// without using cycleVars (which holds single-round leases/resources and gates requireCycleVars).
function confirmationPlan(d: Experiment, basePlan: Data, candidate: Data, group: Data, tier: string, seeds: number[]): Data {
  const { appended: _dropAppended, reuse: _dropReuse, ...cleanGroup } = group;
  const { questions: _dropQuestions, ...cleanBase } = basePlan;
  const source = d.rounds.find((r: Data) => r.n === candidate.cycle);
  if (!source) return { ...cleanBase, tier, skipControl: false, groups: [controlGroup(d), { ...cleanGroup, control: false, confirm: true }], seeds };
  const { comparison: _cyclePlan, workloadVars: _oldWorkloadVars, ...plan } = cleanBase;
  const inherit = ({ comparison: _own, appended: _app, reuse: _r, ...rest }: Data): Data => rest;
  const { dataset, spec, vars } = workloadOf(source, source.plan?.groups?.find((g: Data) => g.id === candidate.id) || cleanGroup);
  const workload = Object.fromEntries(Object.entries({ dataset, spec }).filter(([, value]) => value));
  const resources = resourceKeys(source.plan);
  // Only carry workload variables that were assigned at the cycle level (cycleVars or a prior confirmation's
  // workloadVars), never lifting file-backed version.config defaults into plan overrides.
  const cycleAssigned: Data = {
    ...(record(source.plan?.workloadVars) ? source.plan.workloadVars : {}),
    ...(record(source.plan?.cycleVars) ? source.plan.cycleVars : {}),
  };
  const workloadVars = vars
    ? Object.fromEntries(Object.entries(vars).filter(([key]) => !resources.includes(key) && Object.hasOwn(cycleAssigned, key)))
    : {};
  const evRef = candidate.evidence?.questionId && candidate.evidence?.reference ? candidate.evidence : null;
  const srcQuestion = evRef ? source.plan?.questions?.find((q: Data) => q.id === evRef.questionId) : null;
  const srcRef = evRef ? source.plan?.groups?.find((g: Data) => g.id === evRef.reference) : null;
  if (srcQuestion && srcRef) {
    const refArm = { ...inherit(structuredClone(srcRef)), control: false, confirm: false };
    // Preserve all shared non-resource scientific cycle variables (not only workloadVars) on workloadVars
    // so requireCycleVars still demands fresh single-round leases/resources via cycleVars.
    const carriedScientific = scientific(cycleAssigned, resources);
    return {
      ...plan,
      ...(Object.keys(workload).length ? { comparison: workload } : {}),
      ...(Object.keys(carriedScientific).length ? { workloadVars: structuredClone(carriedScientific) } : {}),
      questions: [structuredClone(srcQuestion)],
      tier,
      skipControl: false,
      groups: [refArm, { ...inherit(cleanGroup), control: false, confirm: true }],
      seeds,
    };
  }
  return { ...plan, ...(Object.keys(workload).length ? { comparison: workload } : {}),
    ...(Object.keys(workloadVars).length ? { workloadVars: structuredClone(workloadVars) } : {}), tier, skipControl: false,
    groups: [inherit(controlGroup(d)), { ...inherit(cleanGroup), control: false, confirm: true }], seeds };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (record(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

// Reject cycleVars keys that would erase treatment differences in a multi-arm plan:
// if any non-control arm defines key k and the arms do not all agree on k, overriding k is forbidden.
// Shared bench keys that only exist as legacy placeholders on control (absent on treatment arms) remain overridable.
export function cycleVarsConflicts(d: Experiment, groups: Data[], cycleVars: unknown): string[] {
  if (!record(cycleVars) || !Array.isArray(groups) || groups.length < 2) return [];
  const keys = Object.keys(cycleVars);
  if (!keys.length) return [];
  const perGroup = groups.map((g: Data) => {
    const isControl = !!(g.control || g.id === 'control');
    const resolved = isControl ? controlGroup(d) : g;
    const ver = d.versions.find((v: Data) => v.id === (resolved.version || d.objective.currentVersion));
    const merged: Data = {
      ...(record(ver?.config) ? ver.config : {}),
      ...(record(ver?.vars) ? ver.vars : {}),
      ...(record(resolved.vars) ? resolved.vars : record(resolved.overrides) ? resolved.overrides : {}),
    };
    return { isControl, merged };
  });
  const conflicts: string[] = [];
  for (const k of keys) {
    const definedByTreatment = perGroup.some((g) => !g.isControl && Object.prototype.hasOwnProperty.call(g.merged, k));
    if (!definedByTreatment) continue;
    const vals = new Set(perGroup.map((g) => Object.prototype.hasOwnProperty.call(g.merged, k) ? canonicalJson(g.merged[k]) : 'undefined'));
    if (vals.size > 1) conflicts.push(k);
  }
  return conflicts;
}

export function hasCycleVars(plan: Data | undefined): boolean {
  return !!plan && record(plan.cycleVars) && Object.keys(plan.cycleVars).length > 0;
}

export function needsCycleVars(d: Experiment): boolean {
  return !!(d.policy?.requireCycleVars || d.upcoming && tierOf(d, d.upcoming)?.requireCycleVars) && !hasCycleVars(d.upcoming);
}

export function notifyAwaitingCycleVars(state: RsiState, d: Experiment, now: number, reason: string) {
  const manager = d.policy?.manager;
  if (!d.objective.projectPath || d.upcoming?.requiresExplicitPlan || !needsCycleVars(d) || !manager?.catId) return;
  const pausedHint = d.objective.state === 'paused' ? '（评估项当前处于暂停态）' : '';
  enqueue(state, d, 'agent', {
    member: manager.catId,
    action: 'cycleVars',
    message: {
      title: '下一周期待绑定本轮参数（cycleVars）',
      body: `${mention(manager)} ${reason}${pausedHint}。因已启用「每轮前须绑定 cycleVars」门禁，系统暂不自动启动下一周期；请先确认外部资源/租约，再调原生 MCP 工具 rsi_operate(op="cycleVars") 绑定本轮参数并启动。`,
    },
  });
}

// A cycle belongs to the version it tests: the first group other than the control that runs another version,
// otherwise the control's version (a cycle that only tries variables on it).
export function testedVersion(plan: Data): string {
  const control = plan.groups.find((g: Data) => g.control);
  return (plan.groups.find((g: Data) => !g.control && g.role !== 'baseline' && g.version && g.version !== control?.version) || control || plan.groups[0]).version;
}

export function skipGroup(state: RsiState, d: Experiment, body: Data, actor: string, now: number): Data {
  const round = d.rounds.find((r: Data) => r.n === Number(body.n));
  if (!round) return { error: 'Cycle not found', status: 404 };
  const group = round.plan.groups.find((g: Data) => g.id === body.group);
  if (!group) return { error: 'Group not found in this cycle', status: 404 };
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason || reason.length > 240) return { error: 'Provide a skip reason (1–240 characters)', status: 400 };
  const previous = groupSkip(round, group.id);
  if (previous && previous.reason === reason) return { ok: true, cycle: round.n, group: group.id, skipped: previous, state: round.state };
  if (!canSkipGroup(round, group.id)) return { error: 'Only a group with no formal attempts started can be skipped', status: 409 };

  const skipped = { stage: 'manual', reason, by: actor, at: now };
  markGroupSkipped(round, group.id, skipped);
  const quick = quickRuns(round).find(run => run.group === group.id);
  if (quick && pendingRun(quick)) Object.assign(quick, { state: 'skipped', end: now, retryable: false, error: null });
  finishCycle(state, d, round, now);
  return { ok: true, cycle: round.n, group: group.id, skipped, state: round.state };
}

export function canStageSkippedRerun(d: Experiment, round: Data): boolean {
  const groups = skippedRerunGroups(round);
  return groups.length > 0 && !rerunControlChanged(d, { rerunOf: round.n, groups })
    && prepSettled(d) && !['done', 'retired'].includes(d.objective.state) && !d.versionRequest
    && !d.rounds.some((r: Data) => ['running', 'interrupted', 'aborting', 'evaluating', 'planned'].includes(r.state) || r.report && (!r.decision || r.decision.deferred));
}

export function rerunSkipped(state: RsiState, d: Experiment, round: Data, actor: string, now: number): Data {
  const groups = skippedRerunGroups(round);
  if (!groups.length) return { error: 'This cycle has no skipped groups', status: 409 };
  if (rerunControlChanged(d, { rerunOf: round.n, groups })) {
    return { error: 'The original control has changed. Use Step 5 to design a new comparison', status: 409 };
  }
  const id = `${d.objective.id}-rerun-skipped`;
  if (d.upcoming?.rerunOf === round.n) return { ok: true, cycle: round.n, plan: d.upcoming, itemId: id };
  if (!canStageSkippedRerun(d, round)) {
    return { error: 'Finish the active cycle, decision and preparation before staging a rerun', status: 409 };
  }
  if (!groups.some(group => group.control || group.id === 'control')) groups.unshift(controlGroup(d));
  const { tier, order, comparison, scenario, hypothesisIds, seeds, quick } = round.plan;
  const linked = (hypothesisIds || []).filter((id: string) => d.hypotheses?.some((h: Data) => h.id === id && !h.archived));
  const plan = { baseline: false, tier, order, comparison, scenario, ...(quick ? { quick: structuredClone(quick) } : {}), ...(linked.length ? { hypothesisIds: linked } : {}),
    groups: stripAppendedGroups(structuredClone(groups)), seeds: freshSeeds(d, seeds.length), explicitSeeds: true, rerunOf: round.n };
  if (!validPlan(plan)) return { error: 'Unable to generate a valid rerun plan with fresh seeds', status: 409 };
  d.upcoming = plan;
  const value = `同周期重测对照与待补跑组：${groups.map(g => `${g.label} [${g.id} · ${g.version}]`).join('；')}。新种子：${plan.seeds.join('、')}。请确认本计划，按需绑定本轮参数后启动。`;
  d.prep = d.prep.filter(item => item.id !== id);
  d.prep.push({ id, section: 'design', title: `补跑第 ${round.n} 周期跳过组`, value, state: 'submitted', neededFrom: 'human', by: actor, at: now });
  message(state, d, now, `已准备第 ${round.n} 周期的补跑计划`, value, 'plan');
  syncObjective(state, d);
  return { ok: true, cycle: round.n, plan, itemId: id };
}

export function rerunControlChanged(d: Experiment, plan: Data): boolean {
  if (!plan.rerunOf) return false;
  const control = plan.groups.find((g: Data) => g.control || g.id === 'control');
  const current = d.versions.find((v: Data) => v.id === d.objective.currentVersion);
  return !current || !!control && (control.version !== current.id || canonicalJson(control.vars) !== canonicalJson(current.vars || {}));
}

const RESERVED_CYCLE_VARS = ['seed', 'tier', 'reservedSeeds', 'pairedPlan'];

function resolveReuseProvenance(d: Experiment, plan: Data, groups: Data[], targetRound?: Data): { error: string; status: number } | null {
  for (const g of groups) {
    if (!g.reuse) continue;
    const issue = reuseIssue(d, { cycle: g.reuse.cycle, group: g.reuse.group }, { plan, group: g, ...(targetRound ? { round: targetRound } : {}) });
    if (issue) return { error: `组 ${g.id} 不能引用第 ${g.reuse.cycle} 周期 · ${g.reuse.group}：${issue}`, status: 409 };
    const srcRound = d.rounds.find((r: Data) => r.n === g.reuse.cycle);
    const srcRuns = (srcRound?.runs || []).filter((r: Data) => r.group === g.reuse.group && r.state === 'done');
    const measuredAt = Math.max(0, ...srcRuns.map((r: Data) => r.end ?? r.start ?? 0)) || srcRound?.end || srcRound?.start || null;
    g.reuse = {
      cycle: g.reuse.cycle,
      group: g.reuse.group,
      arm: armOf(d, g.reuse.cycle, g.reuse.group),
      measuredAt,
    };
  }
  return null;
}

export function cycleCardHours(round: Data): number {
  const byId = new Map<string, Data>((round.plan?.groups || []).map((g: Data) => [g.id, g]));
  let total = 0;
  for (const run of executionRuns(round)) {
    if (typeof run.start !== 'number' || typeof run.end !== 'number' || !Number.isFinite(run.start) || !Number.isFinite(run.end) || run.end < run.start) continue;
    const cards = Array.isArray(run.slot) && run.slot.length ? run.slot.length : groupNeed(byId.get(run.group));
    total += cards * (run.end - run.start) / 3_600_000;
  }
  return Math.round(total * 10000) / 10000;
}

function recordCycleCardHours(d: Experiment, round: Data) {
  const total = cycleCardHours(round);
  const accounted = typeof round.cardHoursAccounted === 'number' ? round.cardHoursAccounted : 0;
  const delta = Math.max(0, total - accounted);
  if (total > 0) round.cardHours = total;
  if (delta > 0) {
    round.cardHoursAccounted = total;
    d.objective.budget ||= { used: 0 };
    d.objective.budget.cardHours = Math.round(((d.objective.budget.cardHours || 0) + delta) * 10000) / 10000;
  }
}

function groupReadoutText(d: Experiment, round: Data, g: Data, scale: Data, cells: Data[], delivery: Data | undefined, visited: Set<string>): Data {
  const arm = armOf(d, round.n, g.id);
  const prefix = arm ? `实验 ${arm} · ${g.label}` : g.label;
  const skip = groupSkip(round, g.id);
  const unpaired = isAppendedUnpaired(round, g);
  const unpairedTag = unpaired ? '（追加，未与已跑组时间配对）' : '';
  if (g.reuse) {
    const key = `${g.reuse.cycle}:${g.reuse.group}`;
    const srcRound = d.rounds.find((r: Data) => r.n === g.reuse.cycle);
    const srcGroup = srcRound?.plan?.groups?.find((x: Data) => x.id === g.reuse.group);
    const refTag = `引用自 第 ${g.reuse.cycle} 周期 · ${g.reuse.arm ? `实验 ${g.reuse.arm}` : g.reuse.group}`;
    let detail = '';
    if (srcRound && srcGroup && !visited.has(key)) {
      visited.add(key);
      const srcScale = roundMetrics(d, srcRound);
      const srcCells = matrix(d, srcRound);
      const srcDelivery = currentDeliveryJudgment(srcScale, srcRound);
      const inner = groupReadoutText(d, srcRound, srcGroup, srcScale, srcCells, srcDelivery, visited);
      detail = inner.summary ? `（${inner.summary}）` : '';
    }
    return { group: g.id, arm, label: g.label, reusedFrom: g.reuse, skipped: null, appended: g.appended || null, unpaired, status: 'reused', summary: `${refTag}${detail}`, line: `- ${prefix}：${refTag}${detail}${unpairedTag}` };
  }
  if (skip) {
    const summary = `未测（${skip.reason}）`;
    return { group: g.id, arm, label: g.label, reusedFrom: null, skipped: skip, appended: g.appended || null, unpaired, status: 'skipped', summary, line: `- ${prefix}：${summary}` };
  }
  const groupRuns = (round.runs || []).filter((r: Data) => r.group === g.id);
  if (delivery) {
    const dg = delivery.groups.find((x: Data) => x.group === g.id);
    if (dg) {
      const table = (scale.slices || []).find((s: Data) => s.id === delivery.criterion.table);
      const statInfo = (id: string) => table?.stats?.find((s: Data) => s.id === id);
      const readouts = [...new Set<string>([delivery.criterion.best, ...(delivery.criterion.readouts || [])])].slice(0, 3);
      const measuredParts = readouts.map((stat) => {
        const entry = dg.stats?.[stat];
        if (!entry || typeof entry.mean !== 'number' || !Number.isFinite(entry.mean)) return null;
        const meta = statInfo(stat);
        const unit = meta?.unit ? ` ${meta.unit}` : '';
        const sd = typeof entry.sd === 'number' && Number.isFinite(entry.sd) ? ` ± ${short(entry.sd)}` : '';
        return `${meta?.name || stat} ${short(entry.mean)}${sd}${unit}`;
      }).filter(Boolean) as string[];
      if (measuredParts.length) {
        const n = dg.stats?.[delivery.criterion.best]?.n ?? dg.seeds?.filter((s: Data) => s.status === 'measured').length ?? 0;
        const summary = `${measuredParts.join('，')}（n=${n}）`;
        return { group: g.id, arm, label: g.label, reusedFrom: null, skipped: null, appended: g.appended || null, unpaired, status: 'measured', summary, line: `- ${prefix}：${summary}${unpairedTag}` };
      }
      const statuses = new Set((dg.seeds || []).map((s: Data) => s.status));
      const reason = statuses.has('outside-limits') ? '未达交付限值'
        : statuses.has('missing-points') ? '曲线缺测点'
        : statuses.has('missing-curve') ? '缺少曲线数据'
        : statuses.has('failed') ? '运行失败'
        : '暂无交付读数';
      return { group: g.id, arm, label: g.label, reusedFrom: null, skipped: null, appended: g.appended || null, unpaired, status: [...statuses][0] || 'pending', summary: reason, line: `- ${prefix}：${reason}${unpairedTag}` };
    }
  }
  const keyMetrics = (scale.items || []).filter((m: Data) => !m.guard).slice(0, 3);
  const parts = keyMetrics.map((m: Data) => {
    const cell = cells.find((c: Data) => c.group === g.id && c.metric === m.id);
    if (!cell || typeof cell.mean !== 'number' || !Number.isFinite(cell.mean)) return null;
    const sd = typeof cell.sd === 'number' && Number.isFinite(cell.sd) ? ` ± ${short(cell.sd)}` : '';
    const unit = m.unit ? ` ${m.unit}` : '';
    return `${m.name || m.id} ${short(cell.mean)}${sd}${unit}（n=${cell.n}）`;
  }).filter(Boolean) as string[];
  if (parts.length) {
    const summary = parts.join('；');
    return { group: g.id, arm, label: g.label, reusedFrom: null, skipped: null, appended: g.appended || null, unpaired, status: 'measured', summary, line: `- ${prefix}：${summary}${unpairedTag}` };
  }
  const failedRun = groupRuns.find((r: Data) => r.state === 'failed' || r.error);
  const pending = groupRuns.some((r: Data) => pendingRun(r) || r.state === 'waitingQuick');
  const summary = pending ? '运行中/排队中' : failedRun ? `失败（${clipTitle(failedRun.error?.raw || '运行失败', 80, '运行失败')}）` : '暂无读数';
  return { group: g.id, arm, label: g.label, reusedFrom: null, skipped: null, appended: g.appended || null, unpaired, status: pending ? 'running' : failedRun ? 'failed' : 'empty', summary, line: `- ${prefix}：${summary}${unpairedTag}` };
}

// Single shared readout projection used by completion notifications, status and lineage (DESIGN §0.2 第 3 条, §0.5 第 6 条).
export function cycleGroupReadouts(d: Experiment, round: Data): Data[] {
  if (!round?.plan?.groups) return [];
  const scale = roundMetrics(d, round);
  const cells = matrix(d, round);
  const delivery = currentDeliveryJudgment(scale, round);
  return round.plan.groups.map((g: Data) => groupReadoutText(d, round, g, scale, cells, delivery, new Set()));
}

export function formatReadoutLines(readouts: Data[]): string {
  return readouts.map((r: Data) => r.line).filter(Boolean).join('\n');
}

function normalizeSubmittedGroups(d: Experiment, rawGroups: unknown): { groups: Data[] } | { error: string; status: number } {
  if (!Array.isArray(rawGroups) || !rawGroups.length) return { error: 'Provide a non-empty groups array', status: 400 };
  const current = d.versions.find((v: Data) => v.id === d.objective.currentVersion);
  if (!current) return { error: 'Unknown current version', status: 409 };
  const arms = d.arms || ensureArms(d);
  const normalized: Data[] = [];
  for (const raw of rawGroups) {
    if (!record(raw)) return { error: 'Each group must be an object', status: 400 };
    let base: Data = {};
    let armNo: number | undefined;
    if (raw.arm !== undefined) {
      const no = Number(raw.arm);
      if (!Number.isSafeInteger(no) || no < 1) return { error: `Invalid arm number ${JSON.stringify(raw.arm)}`, status: 400 };
      const found = arms.find((a: Data) => a.no === no);
      if (!found) return { error: `Unknown arm ${no}`, status: 404 };
      armNo = no;
      const { version: armVersion, dataset: armDatasetLabel, spec: armSpecLabel, ...armVars } = found.labels || {};
      const armDataset = armDatasetLabel ?? found.conditions?.workload?.dataset;
      const armSpec = armSpecLabel ?? found.conditions?.workload?.spec;
      const armComparison = Object.fromEntries(Object.entries({ dataset: armDataset, spec: armSpec }).filter(([, v]) => text(v)));
      const reconstructedVars = record(found.declaredVars) ? found.declaredVars : armVars;
      base = {
        label: found.name,
        version: armVersion || current.id,
        vars: structuredClone(reconstructedVars),
        ...(Object.keys(armComparison).length ? { comparison: armComparison } : {}),
        ...(text(found.conditions?.method) ? { method: found.conditions.method } : {}),
      };
    }
    const id = text(raw.id) ? raw.id.trim() : '';
    if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) return { error: `Invalid group id ${JSON.stringify(raw.id)}`, status: 400 };
    const label = text(raw.label) ? raw.label.trim() : (base.label || '');
    if (!label) return { error: `Group ${id} requires a non-empty label`, status: 400 };
    const rawVars = raw.vars ?? raw.overrides;
    if (rawVars !== undefined && !record(rawVars)) return { error: `Group ${id} vars must be a JSON object`, status: 400 };
    const vars = { ...(base.vars || {}), ...(rawVars ? structuredClone(rawVars) : {}) };
    const version = text(raw.version) ? raw.version.trim() : (base.version || current.id);
    if (!d.versions.some((v: Data) => v.id === version)) return { error: `Unknown group version ${JSON.stringify(version)}`, status: 404 };
    if (raw.role !== undefined && raw.role !== 'baseline') return { error: `Invalid role on group ${id}`, status: 400 };
    if (raw.slots !== undefined && !(Number.isSafeInteger(raw.slots) && raw.slots >= 1 && raw.slots <= 64)) return { error: `Invalid slots on group ${id}`, status: 400 };
    if (raw.method !== undefined && (!text(raw.method) || raw.method.trim().length > 240)) return { error: `Invalid method on group ${id}`, status: 400 };
    if (raw.comparison !== undefined && !validComparisonScope(raw.comparison)) return { error: `Invalid comparison on group ${id}`, status: 400 };
    if (raw.notes !== undefined && !validGroupNotes(raw.notes)) return { error: `Invalid notes on group ${id}`, status: 400 };
    if (!validReuseRef(raw.reuse)) return { error: `Invalid reuse reference on group ${id}: expected { cycle, group }`, status: 400 };
    const comparison = raw.comparison !== undefined ? structuredClone(raw.comparison) : base.comparison;
    const method = raw.method !== undefined ? raw.method.trim() : base.method;
    const verObj = d.versions.find((v: Data) => v.id === version);
    const exactArm = armNo !== undefined
      && raw.version === undefined
      && rawVars === undefined
      && raw.comparison === undefined
      && raw.method === undefined;
    const group: Data = {
      id,
      label,
      version,
      vars,
      control: !!(raw.control || id === 'control'),
      confirm: !!raw.confirm,
      ...(comparison ? { comparison } : {}),
      ...(method ? { method } : {}),
      ...(raw.notes !== undefined ? { notes: structuredClone(raw.notes) } : {}),
      ...(raw.role ? { role: raw.role } : {}),
      ...(raw.slots !== undefined ? { slots: raw.slots } : {}),
      ...(raw.reuse ? { reuse: { cycle: Number(raw.reuse.cycle), group: String(raw.reuse.group).trim() } } : {}),
      ...(armNo !== undefined ? { _armRef: { no: armNo, exact: exactArm } } : {}),
    };
    if (!group.role && verObj?.role === 'baseline' && groupUsesVersionDefaults(group, verObj)) group.role = 'baseline';
    normalized.push(group);
  }
  if (new Set(normalized.map((g) => g.id)).size !== normalized.length) {
    return { error: 'Group ids must be unique', status: 400 };
  }
  return { groups: normalized };
}

function verifyAndStripArmRefs(d: Experiment, plan: Data, groups: Data[]): { error: string; status: number } | null {
  const arms = d.arms || ensureArms(d);
  for (const g of groups) {
    const ref = g._armRef;
    delete g._armRef;
    if (!ref?.exact) continue;
    const found = arms.find((a: Data) => a.no === ref.no);
    if (!found) return { error: `Unknown arm ${ref.no}`, status: 404 };
    const { identity } = armIdentity(d, plan, g);
    if (identity !== found.identity) {
      return {
        error: `无法按实验 ${ref.no} 的原冻结条件重建组 ${g.id}（版本配置、默认变量、工作负载或测法已变化），请显式指定条件提交新组`,
        status: 409,
      };
    }
  }
  return null;
}

function groupSpecSignature(g: Data): string {
  return canonicalJson({
    id: g.id,
    version: g.version,
    vars: g.vars || {},
    comparison: g.comparison || null,
    method: g.method || null,
    role: g.role || null,
    slots: g.slots ?? null,
    control: !!g.control,
    confirm: !!g.confirm,
    reuse: g.reuse ? { cycle: g.reuse.cycle, group: g.reuse.group } : null,
  });
}

function rawGroupSignature(raw: Data): string {
  const rawVars = raw.vars ?? raw.overrides;
  return canonicalJson({
    id: text(raw.id) ? raw.id.trim() : null,
    arm: raw.arm !== undefined ? Number(raw.arm) : null,
    version: text(raw.version) ? raw.version.trim() : null,
    vars: record(rawVars) ? rawVars : null,
    comparison: raw.comparison ?? null,
    method: text(raw.method) ? raw.method.trim() : null,
    role: raw.role ?? null,
    slots: raw.slots ?? null,
    control: raw.control !== undefined ? !!raw.control : null,
    confirm: !!raw.confirm,
    reuse: record(raw.reuse)
      ? { cycle: Number(raw.reuse.cycle), group: text(raw.reuse.group) ? raw.reuse.group.trim() : null }
      : null,
  });
}

function rawAppendGroupsSignature(input: Data): string {
  return canonicalJson({
    n: input.n !== undefined && input.n !== '' ? Number(input.n) : null,
    startSupplementary: input.startSupplementary ?? null,
    groups: Array.isArray(input.groups) ? input.groups.map((g: unknown) => record(g) ? rawGroupSignature(g) : g) : null,
  });
}

function validateInlineCycleVars(d: Experiment, groups: Data[], raw: unknown): { vars?: Data } | { error: string; status: number } {
  if (raw === undefined || raw === null) return {};
  if (!record(raw)) return { error: 'cycleVars must be a JSON object', status: 400 };
  const forbidden = RESERVED_CYCLE_VARS.filter((k) => Object.prototype.hasOwnProperty.call(raw, k));
  if (forbidden.length) return { error: `cycleVars cannot override Host-managed keys: ${forbidden.join(', ')}`, status: 400 };
  const encoded = JSON.stringify(raw);
  if (encoded.length > 65_536) return { error: 'cycleVars exceeds 64 KiB limit', status: 400 };
  const conflicts = cycleVarsConflicts(d, groups, raw);
  if (conflicts.length) return { error: `cycleVars cannot override keys that differ across groups: ${conflicts.join(', ')}`, status: 400 };
  return Object.keys(raw).length ? { vars: JSON.parse(encoded) } : {};
}

function submitPayloadSignature(input: Data): string {
  return canonicalJson({
    n: input.n !== undefined && input.n !== '' ? Number(input.n) : null,
    groups: Array.isArray(input.groups) ? input.groups.map((g: unknown) => record(g) ? rawGroupSignature(g) : g) : null,
    seeds: input.seeds ?? null,
    seedCount: input.seedCount ?? null,
    order: input.order ?? null,
    tier: input.tier ?? null,
    cycleVars: input.cycleVars ?? null,
    comparison: input.comparison ?? null,
    questions: input.questions ?? null,
    scenario: input.scenario ?? null,
    hypothesisIds: input.hypothesisIds ?? null,
    quick: input.quick ?? null,
    slotsAA: input.slotsAA ?? null,
    reservedSeeds: input.reservedSeeds ?? null,
    skipControl: input.skipControl ?? null,
    dataBlocks: input.dataBlocks ?? null,
    start: input.start ?? null,
    supplementary: input.supplementary ?? null,
    startSupplementary: input.startSupplementary ?? null,
  });
}

// One-call group submission & supplementary cycle launch (DESIGN §0.2 第 3 条, §0.3 第 5–6 条, §0.7 第 3、7 条).
export function submitGroups(state: RsiState, d: Experiment, input: Data, actor: string, actorCatId: string | undefined, now: number): Data {
  if (!d?.objective.projectPath) return { error: 'Real experimental objective not found', status: 404 };
  const idempotencyKey = text(input.idempotencyKey) ? input.idempotencyKey.trim() : undefined;
  const payloadSig = submitPayloadSignature(input);
  if (idempotencyKey) {
    const existing = d.rounds.find((r: Data) => r.submitKey === idempotencyKey);
    if (existing) {
      if (existing.submitSig && existing.submitSig !== payloadSig) {
        return { error: `idempotencyKey ${idempotencyKey} already used with different payload`, status: 409 };
      }
      return { ok: true, idempotent: true, cycle: existing.n, supplementary: !!existing.supplementary, state: existing.state };
    }
  }
  const parsedGroups = normalizeSubmittedGroups(d, input.groups);
  if ('error' in parsedGroups) return parsedGroups;
  if (['done', 'retired'].includes(d.objective.state)) return { error: 'Objective has ended', status: 409 };
  if (d.objective.state === 'paused') return { error: 'Objective is paused', status: 409 };
  if (!prepSettled(d)) return { error: 'Complete initialization preparation first', status: 409 };
  if (d.executor.state !== 'passed' || !d.executor.commands) return { error: 'Register and pass rsi.executor first', status: 409 };
  if (d.rounds.some((r: Data) => ['running', 'aborting', 'interrupted'].includes(r.state))) {
    return { error: 'Finish or abort the currently running cycle first (or use appendGroups to add groups mid-cycle)', status: 409 };
  }
  if (d.versionRequest?.repair) return { error: 'Wait for the pending execution repair to finish first', status: 409 };
  if (d.objective.stop?.maxCycles && (d.objective.budget?.used || 0) >= d.objective.stop.maxCycles) {
    return { error: `已完成最多 ${d.objective.stop.maxCycles} 个周期，达到周期预算上限`, status: 409 };
  }

  const current = d.versions.find((v: Data) => v.id === d.objective.currentVersion)!;
  for (const g of parsedGroups.groups) {
    if (!g.reuse && (g.control || g.id === 'control')) {
      if (g.version !== current.id) {
        return { error: `对照组（control）必须使用当前默认版本 ${current.id}`, status: 400 };
      }
      if (current.vars !== undefined && current.vars !== null && canonicalJson(g.vars) !== canonicalJson(current.vars)) {
        return { error: `对照组（control）的变量必须与当前默认版本 ${current.id} 一致`, status: 400 };
      }
    }
  }
  const lastRound = d.rounds.at(-1);
  const templatePlan = d.upcoming || lastRound?.plan || {};
  const hasSameCycleControl = parsedGroups.groups.some((g) => (g.control || g.id === 'control') && !g.reuse);
  const defaultTierId = d.policy.tiers
    ? (templatePlan.tier || tiersOf(d)[0].id)
    : (hasSameCycleControl ? (templatePlan.tier || 'confirm') : 'explore');
  const tierId = input.tier ?? defaultTierId;
  const tier = tierOf(d, { tier: tierId });
  if (!tier) return { error: `Unknown tier ${JSON.stringify(tierId)}`, status: 400 };
  if (input.skipControl === true && tier.requireControl) {
    return { error: d.policy.tiers ? 'skipControl requires an optional-control tier' : 'skipControl is only allowed when tier is "explore"', status: 400 };
  }
  let groups = parsedGroups.groups;
  if (!groups.some((g) => !g.reuse)) {
    return { error: '每个周期至少有一组实际运行，不能全部为引用组', status: 400 };
  }
  const parsedQuestions = normalizeQuestions(input.questions);
  if ('error' in parsedQuestions) return parsedQuestions;
  const order = input.order !== undefined ? input.order : templatePlan.order;
  if (order !== undefined && !validOrder(order)) return { error: `order must be one of ${RUN_ORDERS.join(', ')}`, status: 400 };
  const quick = input.quick !== undefined ? (input.quick === null ? undefined : structuredClone(input.quick)) : (templatePlan.quick ? structuredClone(templatePlan.quick) : undefined);
  if (!validQuick(quick)) return { error: 'Invalid quick configuration', status: 400 };
  const comparisonScope = input.comparison !== undefined ? (input.comparison === null ? undefined : structuredClone(input.comparison)) : (templatePlan.comparison ? structuredClone(templatePlan.comparison) : undefined);
  if (!validComparisonScope(comparisonScope)) return { error: 'Invalid comparison scope', status: 400 };
  if (tier.requireControl && !parsedQuestions.questions && !hasSameCycleControl) {
    if (groups.some((g) => g.id === 'control')) {
      return { error: '该层级需要同周期实跑对照组，不能用引用组占名为 control', status: 400 };
    }
    groups = [controlGroup(d), ...groups];
  }
  if (input.slotsAA !== undefined && !['solo', 'parallel'].includes(input.slotsAA)) return { error: 'slotsAA must be "solo" or "parallel"', status: 400 };
  const blocks = parseDataBlocks(input.dataBlocks);
  if (blocks.error) return { error: blocks.error, status: 400 };

  let seeds: number[];
  let explicitSeeds = false;
  if (input.seeds !== undefined) {
    if (!Array.isArray(input.seeds) || !input.seeds.length || input.seeds.some((s: unknown) => !Number.isSafeInteger(s) || (s as number) < 0) || new Set(input.seeds).size !== input.seeds.length) {
      return { error: 'seeds must be a non-empty array of distinct non-negative integers', status: 400 };
    }
    seeds = [...(input.seeds as number[])];
    explicitSeeds = true;
  } else {
    const defaultCount = Array.isArray(templatePlan.seeds) && templatePlan.seeds.length ? templatePlan.seeds.length : 1;
    const seedCount = input.seedCount !== undefined ? Number(input.seedCount) : defaultCount;
    if (!Number.isInteger(seedCount) || seedCount < 1 || seedCount > 20) {
      return { error: 'seedCount must be an integer between 1 and 20', status: 400 };
    }
    seeds = tier.seedPolicy === 'fixed' && Array.isArray(templatePlan.seeds) && templatePlan.seeds.length === seedCount
      ? [...templatePlan.seeds]
      : freshSeeds(d, seedCount);
  }

  const cv = validateInlineCycleVars(d, groups, input.cycleVars);
  if ('error' in cv) return cv;
  const plan: Data = {
    baseline: false,
    tier: tier.id,
    skipControl: !tier.requireControl && !groups.some((g) => g.control),
    groups,
    seeds,
    ...(explicitSeeds ? { explicitSeeds: true } : {}),
    ...(order ? { order } : {}),
    ...(quick ? { quick } : {}),
    ...(comparisonScope ? { comparison: comparisonScope } : {}),
    ...(parsedQuestions.questions ? { questions: parsedQuestions.questions } : {}),
    ...(input.scenario !== undefined ? { scenario: input.scenario } : templatePlan.scenario !== undefined ? { scenario: templatePlan.scenario } : {}),
    ...(input.hypothesisIds !== undefined ? { hypothesisIds: input.hypothesisIds } : {}),
    ...(input.slotsAA ? { slotsAA: input.slotsAA } : {}),
    ...(input.reservedSeeds !== undefined ? { reservedSeeds: input.reservedSeeds } : {}),
    ...(blocks.data ? { dataBlocks: blocks.data } : {}),
    ...(cv.vars ? { cycleVars: cv.vars } : {}),
  };
  if (!validPlan(plan)) return { error: 'Invalid cycle plan', status: 400 };
  const assocErr = planAssociations(d, plan);
  if (assocErr) return { error: assocErr, status: 400 };
  const explicitErr = explicitSeedIssue(d, plan);
  if (explicitErr) return { error: explicitErr, status: 409 };
  if (plan.reservedSeeds !== undefined && (d.policy.tiers ? tier.id === tiersOf(d).at(-1)!.id : tier.id !== 'explore')) {
    return { error: 'reservedSeeds is only allowed on a screening/explore tier', status: 400 };
  }
  const reservedErr = reservedSeedIssue(d, plan.reservedSeeds, plan.seeds);
  if (reservedErr) return { error: reservedErr.message, status: 400 };

  const slots = slotPolicy(d, plan);
  if (slots) plan.slotPolicy = slots;
  const slotErr = slotPlanIssue(d, plan);
  if (slotErr) return { error: slotErr, status: 409 };
  if ((d.policy.requireCycleVars || tier.requireCycleVars) && !hasCycleVars(plan)) {
    return { error: '本评估项已启用每轮前须绑定 cycleVars 门禁，请在本次提交中传入 cycleVars', status: 409 };
  }
  const gap = tierBlocker(d, plan, tier);
  if (gap) return { error: `Required lower-tier evidence is missing: ${gap}`, status: 409 };
  plan.tierRule = { ...structuredClone(tier), requireCycleVars: !!d.policy.requireCycleVars || tier.requireCycleVars, adoption: tier.id === tiersOf(d).at(-1)!.id };

  const armRefErr = verifyAndStripArmRefs(d, plan, plan.groups);
  if (armRefErr) return armRefErr;
  const reuseErr = resolveReuseProvenance(d, plan, plan.groups);
  if (reuseErr) return reuseErr;
  if (tier.requireControl && parsedQuestions.questions) {
    const refIssue = questionReferenceIssue(d, plan);
    if (refIssue) return refIssue;
  }
  if (d.candidate?.evidence?.questionId && plan.groups.some((g: Data) => g.confirm)) {
    const confirmGroup = plan.groups.find((g: Data) => g.confirm);
    const expectedRef = plan.groups.find((g: Data) => g.id === d.candidate.evidence.reference);
    const sourceRound = d.rounds.find((r: Data) => r.n === d.candidate.cycle);
    const confirmIssue = confirmationConditionIssue(d, sourceRound, { plan, runs: [] }, d.candidate, confirmGroup, expectedRef);
    if (confirmIssue) return { error: confirmIssue, status: 409 };
  }

  if (input.start === false) {
    const staged = structuredClone(plan);
    delete staged.slotPolicy;
    delete staged.tierRule;
    delete staged.frozen;
    d.upcoming = staged;
    syncObjective(state, d);
    return { ok: true, staged: true, plan: d.upcoming };
  }

  const n = Math.max(0, ...d.rounds.map((r: Data) => r.n)) + 1;
  const pendingPrior = [...d.rounds].reverse().find((r: Data) =>
    r.state === 'evaluating' || (r.analysis?.waiting?.length && !r.decision) || (r.report && !r.decision));
  const supplementary = !!pendingPrior || input.supplementary === true;
  if (!d.policy.confirmSeeds && plan.tierRule?.adoption !== false && plan.seeds.length > 0) d.policy.confirmSeeds = plan.seeds.length;
  freezeGroups(d, plan, plan.groups, { cycle: n, at: now, by: actor });
  const execGroups = plan.groups.filter((g: Data) => !g.reuse);
  const round: Data = {
    n,
    tier: plan.tier,
    ...(plan.scenario ? { scenario: plan.scenario } : {}),
    ...(plan.hypothesisIds ? { hypothesisIds: [...plan.hypothesisIds] } : {}),
    version: testedVersion(plan),
    start: now,
    end: null,
    state: 'running',
    plan,
    metrics: structuredClone(d.metrics),
    report: null,
    decision: null,
    events: [],
    executionRevisions: Object.fromEntries(d.versions.filter((v: Data) => v.revisions?.length).map((v: Data) => [v.id, v.revisions.at(-1).rev])),
    frozenExecutionRevisions: Object.fromEntries(d.versions.map((v: Data) => [v.id, v.revisions?.at(-1)?.rev ?? 0])),
    ...(supplementary ? { supplementary: true, ...(pendingPrior ? { supplementaryOf: pendingPrior.n } : {}) } : {}),
    ...(actorCatId ? { submittedBy: actorCatId } : {}),
    submittedByLabel: actor,
    ...(idempotencyKey ? { submitKey: idempotencyKey, submitSig: payloadSig } : {}),
    ...(plan.quick ? {
      quick: Object.fromEntries(execGroups.map((g: Data) => [g.id, {
        id: `${d.objective.id}-${n}-quick:${g.id}`, group: g.id, seed: plan.seeds[0], stage: 'quick',
        state: 'queued', start: null, end: null, error: null,
      }])),
    } : {}),
    runs: orderedPairs(execGroups, plan.seeds, plan.order).map(({ group: g, seed }) => ({
      id: `${d.objective.id}-${n}-${g.id}-s${seed}`, group: g.id, seed,
      state: plan.quick ? 'waitingQuick' : 'queued', start: null, end: null, retries: 0, attempts: [], metrics: {}, artifacts: [], env: {}, log: '', error: null,
    })),
  };
  const preparer = d.members.find((member) => member.role === 'prepare' && member.catId);
  if (preparer) round.stageMembers = { prep: { catId: preparer.catId, name: preparer.name } };
  d.rounds.push(round);
  d.objective.round = round.n;
  d.objective.state = 'running';
  enqueue(state, d, 'run', { cycle: round.n });
  syncObjective(state, d);
  return {
    ok: true,
    cycle: round.n,
    supplementary,
    ...(pendingPrior ? { supplementaryOf: pendingPrior.n } : {}),
    arms: structuredClone(plan.frozen.arms),
    runsCount: round.runs.length,
    state: round.state,
  };
}

// Mid-cycle group append with idempotency, frozen resource pool/seed inheritance, paired-order tagging,
// and atomic CAS handoff when the cycle finished first (DESIGN §0.3 第 6 条, §0.6 第 10 条, §0.7 第 2 条).
export function appendGroups(state: RsiState, d: Experiment, input: Data, actor: string, actorCatId: string | undefined, now: number): Data {
  if (!d?.objective.projectPath) return { error: 'Real experimental objective not found', status: 404 };
  const idempotencyKey = text(input.idempotencyKey) ? input.idempotencyKey.trim() : undefined;
  const payloadSig = rawAppendGroupsSignature(input);
  const submitSig = submitPayloadSignature({ ...input, supplementary: true });

  if (idempotencyKey) {
    for (const r of d.rounds) {
      const prior = (r.appends || []).find((a: Data) => a.key === idempotencyKey);
      if (prior) {
        if (prior.sig && prior.sig !== payloadSig) {
          return { error: `idempotencyKey ${idempotencyKey} already used with different groups`, status: 409 };
        }
        return { ok: true, idempotent: true, appended: true, cycle: r.n, addedGroups: [...prior.groupIds], runsAdded: 0, unpaired: !!prior.unpaired, state: r.state };
      }
      if (r.submitKey === idempotencyKey) {
        if (r.submitSig && r.submitSig !== submitSig) {
          return { error: `idempotencyKey ${idempotencyKey} already used with different payload`, status: 409 };
        }
        return { ok: true, idempotent: true, appended: false, previousCycleFinished: true, cycle: r.n, supplementary: true, state: r.state };
      }
    }
  }
  const parsedGroups = normalizeSubmittedGroups(d, input.groups);
  if ('error' in parsedGroups) return parsedGroups;
  if (['done', 'retired', 'paused'].includes(d.objective.state)) {
    return { error: `Objective is ${d.objective.state}`, status: 409 };
  }

  const explicitN = input.n !== undefined && input.n !== '' ? Number(input.n) : undefined;
  const targetN = explicitN !== undefined
    ? explicitN
    : (input._pinnedN !== undefined ? Number(input._pinnedN) : undefined);
  if (targetN !== undefined && (!Number.isSafeInteger(targetN) || targetN < 1)) {
    return { error: 'Provide a positive integer cycle number n', status: 400 };
  }
  const round = targetN !== undefined
    ? d.rounds.find((r: Data) => r.n === targetN)
    : (d.rounds.find((r: Data) => r.state === 'running') || d.rounds.at(-1));
  if (!round) return { error: targetN !== undefined ? `Cycle ${targetN} not found` : 'No cycle found', status: 404 };

  // Without an explicit idempotencyKey, re-submitting the exact same already-appended groups is idempotent.
  const existingById = new Map<string, Data>((round.plan?.groups || []).map((g: Data) => [g.id, g]));
  if (parsedGroups.groups.every((g) => {
    const prev = existingById.get(g.id);
    return !!prev?.appended && groupSpecSignature(prev) === groupSpecSignature(g);
  })) {
    return {
      ok: true,
      idempotent: true,
      appended: true,
      cycle: round.n,
      addedGroups: parsedGroups.groups.map((g) => g.id),
      runsAdded: 0,
      unpaired: parsedGroups.groups.some((g) => !!existingById.get(g.id)?.appended?.unpaired),
      state: round.state,
    };
  }

  if (round.state !== 'running') {
    if (['evaluating', 'done', 'repairing', 'aborted'].includes(round.state)) {
      if (input.startSupplementary === true) {
        const res = submitGroups(state, d, { ...input, supplementary: true }, actor, actorCatId, now);
        if (res.error) return { ...res, previousCycle: round.n };
        return {
          ...res,
          appended: false,
          previousCycleFinished: true,
          previousCycle: round.n,
          message: '本周期已跑完，已用这些组开启补充周期',
        };
      }
      return { error: '本周期已跑完', code: 'CYCLE_FINISHED', cycle: round.n, state: round.state, status: 409 };
    }
    return { error: `第 ${round.n} 周期当前状态为 ${round.state}，不能追加组`, cycle: round.n, status: 409 };
  }

  const newGroups = parsedGroups.groups;
  for (const g of newGroups) {
    if (existingById.has(g.id)) {
      return { error: `组 ID "${g.id}" 已存在于第 ${round.n} 周期中`, status: 409 };
    }
    if (g.control || g.id === 'control') {
      return { error: '运行中追加组不能声明为对照组（control）', status: 400 };
    }
  }
  const combinedGroups = [...round.plan.groups, ...newGroups];
  const cvConflicts = cycleVarsConflicts(d, combinedGroups, round.plan.cycleVars);
  if (cvConflicts.length) {
    return { error: `追加组与本周期冻结的 cycleVars 冲突：${cvConflicts.join(', ')}`, status: 409 };
  }
  // Enforce the frozen slotPolicy from when the cycle started, never a later mutated d.policy.slots.
  if (round.plan.slotPolicy) {
    const frozenSlotD = { ...d, policy: { ...d.policy, slots: round.plan.slotPolicy } };
    const slotErr = slotPlanIssue(frozenSlotD, { ...round.plan, groups: combinedGroups });
    if (slotErr) return { error: slotErr, status: 409 };
  }
  if (round.plan.tierRule?.promoteFrom && newGroups.some((g) => !g.reuse && !g.control && g.role !== 'baseline')) {
    const gap = tierBlocker(d, { ...round.plan, groups: newGroups.filter((g) => !g.reuse) }, round.plan.tierRule);
    if (gap) return { error: `Required lower-tier evidence is missing for appended group: ${gap}`, status: 409 };
  }
  const armRefErr = verifyAndStripArmRefs(d, round.plan, newGroups);
  if (armRefErr) return armRefErr;
  const reuseErr = resolveReuseProvenance(d, round.plan, newGroups, round);
  if (reuseErr) return reuseErr;
  const tierReqControl = round.plan.tierRule?.requireControl ?? tierOf(d, round.plan)?.requireControl;
  if (tierReqControl && Array.isArray(round.plan.questions) && round.plan.questions.length > 0) {
    const refIssue = questionReferenceIssue(d, { ...round.plan, groups: combinedGroups });
    if (refIssue) return refIssue;
  }

  const unpaired = round.plan.order === 'interleaved' || round.plan.order === 'balanced';
  for (const g of newGroups) {
    g.appended = {
      by: actor,
      ...(actorCatId ? { byCatId: actorCatId } : {}),
      at: now,
      unpaired,
      ...(unpaired ? { note: '追加，未与已跑组时间配对' } : {}),
    };
  }
  freezeGroups(d, round.plan, newGroups, { cycle: round.n, at: now, by: actor });
  round.executionRevisions ||= {};
  const existingGroupVersions = new Set<string>((round.plan.groups || []).map((g: Data) => g.version).filter(Boolean));
  const frozenRevs: Data | undefined = record(round.frozenExecutionRevisions) ? round.frozenExecutionRevisions : undefined;
  for (const g of newGroups) {
    const ver = d.versions.find((v: Data) => v.id === g.version);
    if (!ver) continue;
    // Never backfill a newer execution revision onto a version already frozen at cycle start (including rev 0)
    // or already present in an existing running cycle's groups, or queued runs of that version would drift mid-cycle.
    const alreadyFrozenAtStart = frozenRevs
      ? Object.hasOwn(frozenRevs, ver.id)
      : (existingGroupVersions.has(ver.id) || (typeof ver.at === 'number' && typeof round.start === 'number' && ver.at <= round.start));
    if (alreadyFrozenAtStart || round.executionRevisions[ver.id] !== undefined) continue;
    if (ver.revisions?.length) {
      const rev = ver.revisions.at(-1).rev;
      round.executionRevisions[ver.id] = rev;
      if (frozenRevs) frozenRevs[ver.id] = rev;
    } else if (frozenRevs) {
      frozenRevs[ver.id] = 0;
    }
  }
  round.plan.groups.push(...newGroups);

  const execNew = newGroups.filter((g) => !g.reuse);
  if (round.plan.quick && execNew.length) {
    round.quick ||= {};
    for (const g of execNew) {
      round.quick[g.id] = {
        id: `${d.objective.id}-${round.n}-quick:${g.id}`, group: g.id, seed: round.plan.seeds[0], stage: 'quick',
        state: 'queued', start: null, end: null, error: null, appended: true, ...(unpaired ? { unpaired: true } : {}),
      };
    }
  }
  const addedRuns = orderedPairs(execNew, round.plan.seeds, round.plan.order).map(({ group: g, seed }) => ({
    id: `${d.objective.id}-${round.n}-${g.id}-s${seed}`, group: g.id, seed,
    state: round.plan.quick ? 'waitingQuick' : 'queued', start: null, end: null, retries: 0, attempts: [], metrics: {}, artifacts: [], env: {}, log: '', error: null,
    appended: true, ...(unpaired ? { unpaired: true } : {}),
  }));
  round.runs.push(...addedRuns);
  (round.appends ||= []).push({
    ...(idempotencyKey ? { key: idempotencyKey } : {}),
    sig: payloadSig,
    groupIds: newGroups.map((g) => g.id),
    by: actor,
    ...(actorCatId ? { byCatId: actorCatId } : {}),
    at: now,
    unpaired,
  });
  (round.events ||= []).push({
    at: now,
    kind: 'append',
    text: `${actor}在第 ${round.n} 周期运行中追加了 ${newGroups.length} 个组：${newGroups.map((g) => g.label).join('、')}${unpaired ? '（追加，未与已跑组时间配对）' : ''}`,
  });
  enqueue(state, d, 'run', { cycle: round.n });
  syncObjective(state, d);
  return {
    ok: true,
    appended: true,
    cycle: round.n,
    addedGroups: newGroups.map((g) => g.id),
    arms: Object.fromEntries(newGroups.map((g) => [g.id, round.plan.frozen.arms[g.id]])),
    runsAdded: addedRuns.length,
    unpaired,
    ...(unpaired ? { note: '追加，未与已跑组时间配对' } : {}),
    state: round.state,
  };
}

export function runCycle(state: RsiState, d: Experiment, now: number, actor = 'system'): Data {
  const readiness = progress(d, now);
  if (!readiness.canRunCycle) return { error: readiness.blockers.find((b) => b.scope === 'all')!.message, blockers: readiness.blockers };
  const interrupted = d.rounds.find((r: Data) => r.state === 'interrupted');
  let round = interrupted;
  if (round) {
    for (const run of [...quickRuns(round), ...activeRuns(round)]) if (run.retryable) Object.assign(run, { state: 'queued', retryable: false, error: null });
    round.state = 'running'; round.end = null;
  } else {
    const planned = d.rounds.find((r: Data) => r.state === 'planned');
    const plan = readiness.plan!;
    const reuseErr = resolveReuseProvenance(d, plan, plan.groups);
    if (reuseErr) return reuseErr;
    const current = d.versions.find((v: Data) => v.id === d.objective.currentVersion);
    if (!current.vars) current.vars = readiness.initialVars!;
    if (!d.policy.confirmSeeds && plan.tierRule?.adoption !== false && plan.seeds.length > 0) d.policy.confirmSeeds = plan.seeds.length;
    const n = planned?.n || Math.max(0, ...d.rounds.map((r: Data) => r.n)) + 1;
    // Only a cycle's start freezes it; a resumed cycle keeps what it started with.
    freezeGroups(d, plan, plan.groups, { cycle: n, at: now, by: actor });
    round = planned || { n };
    const preparer = d.members.find(member => member.role === 'prepare' && member.catId);
    if (preparer) round.stageMembers = { ...round.stageMembers, prep: { catId: preparer.catId, name: preparer.name } };
    round.executionRevisions = Object.fromEntries(d.versions.filter((v: Data) => v.revisions?.length).map((v: Data) => [v.id, v.revisions.at(-1).rev]));
    round.frozenExecutionRevisions = Object.fromEntries(d.versions.map((v: Data) => [v.id, v.revisions?.at(-1)?.rev ?? 0]));
    const execGroups = plan.groups.filter((g: Data) => !g.reuse);
    if (plan.quick) {
      round.quick = Object.fromEntries(execGroups.map((g: Data) => [g.id, {
        id: `${d.objective.id}-${n}-quick:${g.id}`, group: g.id, seed: plan.seeds[0], stage: 'quick',
        state: 'queued', start: null, end: null, error: null,
      }]));
    }
    Object.assign(round, { tier: plan.tier || 'confirm', ...(plan.scenario ? { scenario: plan.scenario } : {}), ...(plan.hypothesisIds ? { hypothesisIds: [...plan.hypothesisIds] } : {}), version: testedVersion(plan), start: now, end: null, state: 'running', plan, metrics: structuredClone(d.metrics), report: null, decision: null, events: [],
      runs: orderedPairs(execGroups, plan.seeds, plan.order).map(({ group: g, seed }) => ({ id: `${d.objective.id}-${n}-${g.id}-s${seed}`, group: g.id, seed,
        state: plan.quick ? 'waitingQuick' : 'queued', start: null, end: null, retries: 0, attempts: [], metrics: {}, artifacts: [], env: {}, log: '', error: null })) });
    if (plan.explicitSeeds && d.upcoming) d.upcoming.requiresExplicitPlan = 'explicitSeeds';
    if (!planned) {
      d.rounds.push(round);
      // One-shot per-cycle runtime overrides and carried confirmation workloadVars are snapshotted onto round.plan.
      if (d.upcoming?.cycleVars) delete d.upcoming.cycleVars;
      if (d.upcoming?.workloadVars) delete d.upcoming.workloadVars;
    }
  }
  d.objective.round = round.n;
  d.objective.state = 'running';
  finishCycle(state, d, round, now);
  if (round.state === 'running') {
    // A manual resume with work to execute moves outside the old run window.
    if (interrupted) delete round.scheduled;
    enqueue(state, d, 'run', { cycle: round.n });
    syncObjective(state, d);
  }
  return { ok: true, cycle: round.n };
}

export function finishCycle(state: RsiState, d: Experiment, round: Data, now: number) {
  if (!['running', 'interrupted'].includes(round.state)) return;
  const groups = executedGroups(round), runs = activeRuns(round);
  if (!groups.length) {
    round.state = 'aborted';
    round.end = now;
    round.aborted = { reason: 'manual', allSkipped: true, note: '全部组已跳过', by: 'system', at: now };
    d.objective.state = 'paused';
    d.objective.resumeTo = 'ready';
    message(state, d, now, `第 ${round.n} 周期已中止：全部组已跳过`, '没有正式运行。未派发评估，也未计入周期预算。', 'conclusion');
    syncObjective(state, d);
    return;
  }
  if (quickRuns(round).some(pendingRun) || runs.some(pendingRun)) return;
  round.end = now;
  recordCycleCardHours(d, round);
  const blocked = runs.find((r: Data) => r.error?.kind === 'evidence');
  if (blocked) {
    round.state = 'aborted'; round.aborted = { reason: 'env', note: blocked.error.raw, by: 'system', at: now };
    d.objective.state = 'paused';
    d.upcoming = { ...round.plan, ...(Array.isArray(round.plan?.groups) ? { groups: stripAppendedGroups(round.plan.groups) } : {}), requiresExplicitPlan: round.plan.explicitSeeds ? 'explicitSeeds' : true }; delete d.upcoming.cycleVars; delete d.upcoming.workloadVars; delete d.upcoming.slotsAA; delete d.upcoming.slotPolicy; delete d.upcoming.frozen;
    message(state, d, now, '证据不匹配，本周期已暂停', `${blocked.error.raw}\n未派发自动修复或晋升。请在第 5 步提交重新筛选的计划、完成准备确认，再绑定必要参数并恢复。`, 'failed');
    syncObjective(state, d); return;
  }
  // Runs of the default version that failed for environment or execution reasons go to the governance member to fix first (PHASE3 §1).
  if (!requestRepair(state, d, round, now)) {
    round.state = 'evaluating';
    d.objective.budget.used++;
    const readouts = cycleGroupReadouts(d, round);
    const readoutBlock = formatReadoutLines(readouts);
    askEvaluation(state, d, round, false, now, readoutBlock);
    notifyCycleFinished(state, d, round, readoutBlock, now);
  }
  syncObjective(state, d);
}

function notifyCycleFinished(state: RsiState, d: Experiment, round: Data, readoutBlock: string, now: number) {
  if (!readoutBlock) return;
  const evaluatorId = d.members.find((m) => m.role === 'evaluate')?.catId;
  const recipients = new Set<string>();
  if (text(round.submittedBy) && round.submittedBy !== evaluatorId) recipients.add(round.submittedBy);
  for (const ap of round.appends || []) {
    if (text(ap.byCatId) && ap.byCatId !== evaluatorId) recipients.add(ap.byCatId);
  }
  if (recipients.size) {
    message(state, d, now, `第 ${round.n} 周期运行完成`, readoutBlock, 'plan');
    for (const catId of recipients) {
      const m = d.members.find((x) => x.catId === catId) || (d.policy?.manager?.catId === catId ? d.policy.manager : { catId, name: catId });
      enqueue(state, d, 'agent', {
        member: catId,
        cycle: round.n,
        action: 'cycleFinished',
        message: {
          title: `第 ${round.n} 周期运行完成（各组关键读数）`,
          body: `${mention(m)} 第 ${round.n} 周期已全部跑完，以下为各组关键读数：\n${readoutBlock}`,
        },
      });
    }
  }
}

export function canGovernPreparation(d: Experiment, round: Data): boolean {
  return !!d.objective.projectPath && !['done', 'retired'].includes(d.objective.state)
    && !!d.members.some(member => member.role === 'iterate' && member.catId)
    && !d.versionRequest && d.rounds.at(-1)?.n === round.n
    && (['running', 'interrupted'].includes(round.state) || round.state === 'aborted' && !!(round.aborted?.allSkipped || round.prepGovernance))
    && !(round.runs || []).some((run: Data) => run.start != null || run.jobId || run.attempts?.length);
}

export function beginCycleAbort(state: RsiState, d: Experiment, round: Data, abort: Data, now: number) {
  round.aborted = abort;
  round.state = 'aborting';
  for (const run of executionRuns(round)) {
    if (run.state === 'running' || run.jobId) run.cancelResult = { status: 'pending' };
    if (pendingRun(run) || run.state === 'waitingQuick') Object.assign(run, { state: 'cancelled', retryable: false, end: now });
  }
  d.objective.state = 'paused';
  d.objective.resumeTo = 'ready';
  if (d.upcoming) delete d.upcoming.cycleVars;
  syncObjective(state, d);
}

export function governPreparation(state: RsiState, d: Experiment, body: Data, actor: string, now: number): Data {
  const round = d.rounds.find((r: Data) => r.n === Number(body.n));
  if (!round) return { error: 'Cycle not found', status: 404 };
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (!note || note.length > 240 || !['execution', 'code'].includes(body.kind)) return { error: 'Specify execution or code and a reason (1–240 characters)', status: 400 };
  if (!canGovernPreparation(d, round)) return { error: 'Governance is available for the latest preparation before any formal run starts', status: 409 };
  if (round.state === 'aborted' && executionRuns(round).some(run => run.jobId)) return { error: 'Confirm cleanup of the outstanding quick job before governance', status: 409 };
  round.prepGovernance = { kind: body.kind, note, by: actor, at: now };
  beginCycleAbort(state, d, round, { reason: 'env', note, by: actor, at: now }, now);
  settleAbort(state, d, round, now);
  return { ok: true, cycle: round.n, state: round.state };
}

function dispatchPrepGovernance(state: RsiState, d: Experiment, round: Data, now: number) {
  const { kind, note } = round.prepGovernance;
  const member = d.members.find(m => m.role === 'iterate')!;
  const direct = kind === 'execution', checks = quickRuns(round);
  const failed = checks.filter(run => run.state === 'failed');
  const versionsByGroup = new Map(round.plan.groups.map((group: Data) => [group.id, group.version]));
  const failedVersions = new Set(failed.map(run => versionsByGroup.get(run.group)));
  const [failedVersion] = failedVersions;
  // A shared failure stays on the cycle's harness. An isolated failure follows its checkout.
  const isolatedFailure = direct && failed.length < checks.length && failedVersions.size === 1 && failedVersion;
  const baseVersion = isolatedFailure || round.version || d.objective.currentVersion;
  round.state = 'repairing';
  d.objective.state = 'running';
  delete d.objective.resumeTo;
  d.versionRequest = { cycle: round.n, title: '修复实验准备阻塞', since: now, decision: null, baseVersion, direct,
    repair: { signature: note, preparation: true, failures: failed.map(run => ({ group: run.group, error: run.error?.raw })) } };
  const target = direct ? `执行修订将记到 ${baseVersion}。如需改目标，请给 rsi_version 传 baseVersion。` : '';
  enqueue(state, d, 'agent', { member: member.catId, cycle: round.n, action: 'version',
    message: { title: '实验准备受阻，转治理迭代', body: `${mention(member)} 第 ${round.n} 周期在正式部署前停止。原因：${note}。先调 rsi_task，修复后用 rsi_version 提交。${target}${WORKTREE}` } });
}

export function settleAbort(state: RsiState, d: Experiment, round: Data, now: number) {
  if (round.state !== 'aborting' || executionRuns(round).some(run => run.cancelResult?.status === 'pending')) return;
  round.end = now;
  if (round.prepGovernance) {
    if (executionRuns(round).some(run => run.jobId)) {
      round.state = 'aborted';
      message(state, d, now, '实验准备已停止，等待清理', '确认快测作业已清理后可重新转入治理。', 'failed');
    } else dispatchPrepGovernance(state, d, round, now);
    syncObjective(state, d);
    return;
  }
  const evidence = activeRuns(round).filter((r: Data) => r.evidence === true);
  const evaluate = round.aborted.reason !== 'env' && evidence.length > 0;
  round.state = evaluate ? 'evaluating' : 'aborted';
  d.objective.budget.used++;
  recordCycleCardHours(d, round);
  const reasons: Data = { budget: '预算用完', env: '环境问题', eliminated: '实测淘汰', manual: '人工停止' };
  const cleanup = executionRuns(round).filter((r: Data) => r.cancelResult).map((r: Data) => `${r.id}: ${r.cancelResult.status}${r.jobId ? `（作业 ${r.jobId} 尚未确认清理）` : ''}`).join('；');
  message(state, d, now, `第 ${round.n} 周期已中止：${reasons[round.aborted.reason]}`,
    `${round.aborted.note || ''}\n保留 ${evidence.length} 次已完成运行；其余队列不会重试。${cleanup ? `\n清理：${cleanup}` : ''}\n评估项已暂停，恢复需明确操作。${evaluate ? '已交评估成员审阅部分证据，不自动晋升。' : '未派发科学评估。'}`, 'conclusion');
  if (evaluate) askEvaluation(state, d, round, false, now);
  syncObjective(state, d);
}

// A repair stops at the night's allowance, after the same failure three times in a row, or when the member takes longer than REPAIR_WAIT.
export const REPAIR_SAME = 3, REPAIR_WAIT = 60 * 60_000;
// The project directory is the user's working tree and may hold work not yet committed: versions are made beside it.
const WORKTREE = '在单独的 git worktree 里、自己的分支上改并在那里提交；不要在项目目录本身改文件、提交、切分支、stash 或 reset（用户的工作区里可能有还没提交的改动）。';
const usableAnalysis = (value: unknown) => {
  const s = typeof value === 'string' ? value.trim() : '';
  return s && !/^[\[{]/.test(s) ? s : '';
};
const signatureOf = (run: Data) => String(usableAnalysis(run.error?.analysis) || run.error?.raw || '').split('\n').map((l) => l.trim()).filter(Boolean).pop()?.replace(/\d+/g, '#').slice(0, 200) || '未知错误';

function requestRepair(state: RsiState, d: Experiment, round: Data, now: number) {
  const defaults = new Set(activeGroups(round).filter(g => (g.version || d.objective.currentVersion) === d.objective.currentVersion).map(g => g.id));
  const failed = activeRuns(round).filter((r: Data) => r.state === 'failed' && r.error?.kind !== 'evidence' && defaults.has(r.group));
  const member = d.members.find((m) => m.role === 'iterate');
  if (!failed.length || !member?.catId) return false;
  const since = windowStart(d.policy.schedule, now), left = (d.policy.repair ?? REPAIR_DEFAULT) - (d.repairs || []).filter((x: Data) => x.at >= since).length;
  const signature = signatureOf(failed[0]), recent = (d.repairs || []).slice(1 - REPAIR_SAME);
  if (left <= 0 || recent.length === REPAIR_SAME - 1 && recent.every((x: Data) => x.signature === signature)) return false;
  round.state = 'repairing';
  d.versionRequest = { cycle: round.n, title: `修第 ${round.n} 周期的运行失败`, direct: true, since: now, decision: null,
    repair: { signature, failures: failed.slice(0, 5).map((r: Data) => ({ run: r.id, group: r.group, seed: r.seed, step: r.error?.step, error: r.error?.raw, analysis: r.error?.analysis || null, log: String(r.log || '').slice(-1500) })) } };
  enqueue(state, d, 'agent', { member: member.catId, cycle: round.n, action: 'version', message: { title: `第 ${round.n} 周期运行失败，请修`,
    body: `${mention(member)} ${failed.length} 次运行失败：${signature}。这是执行修复：只修让它跑不起来的问题，不改训练和评测。先调原生 MCP 工具 rsi_task 看失败详情；修好提交 git 后调 rsi_version，插件用修好的版本重跑这一周期的计划。${WORKTREE}修不了就调 rsi_version({cannot:"原因"})，交给评估成员下结论。本晚还能自动修 ${left} 次。` } });
  message(state, d, now, `第 ${round.n} 周期运行失败，交给 ${member.name} 修`, `错误：${signature}\n\n修好后用修好的版本重跑这一周期的计划；本晚还能自动修 ${left} 次。`, 'plan');
  return true;
}

// A repair that does not come (the member cannot make it, or takes too long): the failed cycle goes to its conclusion as before.
export function abandonRepair(state: RsiState, d: Experiment, reason: string, now: number) {
  const round = d.rounds.find((r: Data) => r.n === d.versionRequest.cycle);
  const preparation = d.versionRequest.repair?.preparation;
  delete d.versionRequest;
  if (preparation) {
    round.state = 'aborted';
    d.objective.state = 'paused';
    d.objective.resumeTo = 'ready';
    if (d.upcoming) d.upcoming.requiresExplicitPlan = 'variableDirection';
    message(state, d, now, `第 ${round.n} 周期实验准备修复退回`, reason, 'conclusion');
    syncObjective(state, d);
    return;
  }
  round.state = 'evaluating';
  d.objective.budget.used++;
  message(state, d, now, `第 ${round.n} 周期的运行失败没有修好`, `${reason}\n\n交给评估成员下结论。`, 'plan');
  askEvaluation(state, d, round, false, now);
  syncObjective(state, d);
}

// Wakes the evaluate member for a cycle that waits for its conclusion (after the runs, and again from the page when that turn ended without one).
export function askEvaluation(state: RsiState, d: Experiment, round: Data, reeval = false, now = Date.now(), readoutBlock?: string) {
  const member = d.members.find((m) => m.role === 'evaluate')!;
  round.evalAskedAt = now;
  delete round.evalStalledNotified;
  delete round.invocationId;
  const lines = readoutBlock ?? formatReadoutLines(cycleGroupReadouts(d, round));
  const summarySection = lines ? `\n\n各组关键读数：\n${lines}` : '';
  enqueue(state, d, 'agent', { member: member.catId, cycle: round.n, action: 'evaluate',
    message: { title: reeval ? `第 ${round.n} 周期：重新分析指标` : `第 ${round.n} 周期跑完`, body: `${mention(member)} ${round.aborted ? '本周期已中止，只评估保留的部分证据，不可当作完整验证或据此晋升。' : ''}${controlSkipped(round) ? '对照组已跳过，只评估各组绝对读数，不可据此比较、采用或晋升。' : ''}${reeval ? `用户请求重新分析第 ${round.n} 周期指标与结论` : `第 ${round.n} 周期跑完`}，调原生 MCP 工具 rsi_task({cycle:${round.n}}) 看同周期对照、各组均值和逐种子结果，再调 rsi_conclude。${EXPECT_HINT}${summarySection}` } });
}

export function matrix(d: Experiment, round: Data) {
  return round.plan.groups.flatMap((group: Data) => roundMetrics(d, round).items.map((metric: Data) => {
    const seeds = round.runs.filter((r: Data) => r.group === group.id).map((r: Data) => ({ seed: r.seed, value: r.metrics?.[metric.id] ?? null, state: r.state, error: r.error }));
    const values = seeds.filter((s: Data) => s.state === 'done' && s.error?.kind !== 'env' && typeof s.value === 'number' && Number.isFinite(s.value)).map((s: Data) => s.value);
    const n = values.length, mean = n ? values.reduce((a: number, b: number) => a + b, 0) / n : null;
    const sd = n > 1 ? Math.sqrt(values.reduce((sum: number, v: number) => sum + (v - mean!) ** 2, 0) / (n - 1)) : null;
    return { group: group.id, metric: metric.id, mean, sd, spread: sd, lo: sd === null ? null : mean! - sd, hi: sd === null ? null : mean! + sd, n, seeds };
  }));
}

export function comparison(d: Experiment, round: Data) {
  const scale = roundMetrics(d, round), groupIds = new Set(activeGroups(round).map(group => group.id));
  const absoluteOnly = controlSkipped(round), runs = activeRuns(round);
  if (scale.fallback) {
    const prev = round.report?.compare;
    if (!absoluteOnly && !round.skipped && prev && Array.isArray(prev.groups)) {
      const prevMatrix = Array.isArray(round.report?.matrix) && round.report.matrix.length
        ? structuredClone(round.report.matrix)
        : matrix(d, round);
      const cloned = structuredClone(prev);
      if (cloned.unrecomputable) {
        delete cloned.preservedFromReport;
        return gateCompare(round, {
          ...cloned,
          cycle: cloned.cycle ?? round.n,
          matrix: prevMatrix,
        });
      }
      return gateCompare(round, {
        ...cloned,
        cycle: cloned.cycle ?? round.n,
        preservedFromReport: true,
        matrix: prevMatrix,
      });
    }
    const cells = matrix(d, round), metrics = scale.items, main = metrics.find((m: Data) => !m.guard);
    const control = activeGroups(round).find((g: Data) => g.control), cell = (group: string) => cells.find((m: Data) => m.group === group && m.metric === main?.id);
    const reference = control && cell(control.id);
    const groups = round.plan.groups.map((g: Data) => {
      const result = cell(g.id);
      const delta = typeof result?.mean === 'number' && typeof reference?.mean === 'number' ? result.mean - reference.mean : null;
      return { group: g.id, version: g.version, control: !!g.control, ...(groupSkip(round, g.id) ? { skipped: groupSkip(round, g.id) } : {}), mean: result?.mean ?? null, delta, eligible: false, guardrails: [], beatsControl: false };
    });
    return gateCompare(round, {
      cycle: round.n,
      against: control?.id || null,
      metric: main?.id,
      dir: main?.dir,
      comparable: false,
      ...(absoluteOnly ? { absoluteOnly } : {}),
      unrecomputable: true,
      unrecomputableReason: `历史量尺 ${scale.version} 快照缺失且无原报告实录，无法按现行 ${d.metrics?.version || ''} 规则复算同周期判定`,
      groups,
      matrix: cells,
    });
  }
  const cells = matrix(d, round), metrics = scale.items, main = metrics.find((m: Data) => !m.guard);
  const cell = (group: string) => cells.find((m: Data) => m.group === group && m.metric === main?.id);
  const valid = (group: string) => groupIds.has(group) && runs.filter((r: Data) => r.group === group).every((r: Data) => r.state === 'done' && !r.error);
  const guardrailsOf = (groupId: string) => runs.filter((r: Data) => r.group === groupId && r.state === 'done').flatMap((r: Data) => metrics.filter((m: Data) => m.guard).map((m: Data) => {
    const value = r.metrics[m.id], pass = typeof value === 'number' && Number.isFinite(value) && (m.dir === 'up' ? value >= m.threshold : value <= m.threshold);
    return { metric: m.id, seed: r.seed, value: value ?? null, threshold: m.threshold, dir: m.dir, pass };
  }));
  const reusedMeanOf = (g: Data): number | null => {
    const srcRound = d.rounds.find((r: Data) => r.n === g.reuse.cycle);
    return srcRound ? matrix(d, srcRound).find((m: Data) => m.group === g.reuse.group && m.metric === main?.id)?.mean ?? null : null;
  };
  const delivery = deliveryJudgment(scale, round);

  // Question-driven comparison (DESIGN §0.3 第 8 条): evaluate every declared question independently,
  // matching only arms identical on all non-question conditions (workload/method/version/other vars).
  if (Array.isArray(round.plan?.questions) && round.plan.questions.length > 0 && main) {
    const guardrailsByGroup = new Map<string, Data[]>();
    for (const g of round.plan.groups) guardrailsByGroup.set(g.id, isReusedGroup(g) ? [] : guardrailsOf(g.id));
    const groupMeanOf = (g: Data): number | null => isReusedGroup(g) ? reusedMeanOf(g) : (cell(g.id)?.mean ?? null);
    const groupValidOf = (g: Data): boolean => valid(g.id) && cell(g.id)?.n === round.plan.seeds.length;
    const { questions, evidence } = evaluateQuestions(d, round, main, groupMeanOf, groupValidOf, guardrailsByGroup);
    const groups = round.plan.groups.map((g: Data) => {
      const mean = groupMeanOf(g);
      const guardrails = guardrailsByGroup.get(g.id) || [];
      const unpaired = isAppendedUnpaired(round, g);
      const ownPairs = evidence.filter((e: Data) => e.group === g.id);
      const baseEntry: Data = {
        group: g.id,
        version: g.version,
        control: !!g.control,
        ...(groupSkip(round, g.id) ? { skipped: groupSkip(round, g.id) } : {}),
        ...(unpaired ? { unpaired: true, unpairedNote: '追加，未与已跑组时间配对' } : {}),
        ...(isReusedGroup(g) ? { reusedFrom: g.reuse, crossCycleReference: true } : {}),
        mean,
        guardrails,
      };
      if (ownPairs.length === 1) {
        const p = ownPairs[0];
        return {
          ...baseEntry,
          questionId: p.questionId,
          reference: p.reference,
          delta: p.delta,
          eligible: p.eligible,
          beatsControl: p.beats,
          ...(p.conditionDrift ? { conditionDrift: p.conditionDrift } : {}),
          ...(p.crossCycleReference ? { crossCycleReference: true } : {}),
          ...(p.workload ? { workload: p.workload } : {}),
          ...(p.diffReason ? { diffReason: p.diffReason } : {}),
          ...(p.missingReference ? { missingReference: p.missingReference } : {}),
        };
      }
      if (ownPairs.length > 1) {
        return {
          ...baseEntry,
          delta: null,
          eligible: ownPairs.some((p: Data) => p.eligible),
          beatsControl: ownPairs.some((p: Data) => p.beats),
          pairs: ownPairs.map((p: Data) => ({
            questionId: p.questionId,
            reference: p.reference,
            delta: p.delta,
            eligible: p.eligible,
            beats: p.beats,
            ...(p.conditionDrift ? { conditionDrift: p.conditionDrift } : {}),
            ...(p.crossCycleReference ? { crossCycleReference: true } : {}),
            ...(p.workload ? { workload: p.workload } : {}),
            ...(p.diffReason ? { diffReason: p.diffReason } : {}),
            ...(p.missingReference ? { missingReference: p.missingReference } : {}),
          })),
        };
      }
      return { ...baseEntry, delta: null, eligible: false, beatsControl: false };
    });
    return gateCompare(round, {
      cycle: round.n,
      against: null,
      metric: main.id,
      dir: main.dir,
      comparable: evidence.some((e: Data) => e.comparable),
      questions,
      evidence,
      groups,
      matrix: cells,
      ...(delivery ? { delivery } : {}),
    });
  }

  const control = executedGroups(round).find((g: Data) => g.control);
  const reusedControl = !control ? activeGroups(round).find((g: Data) => g.control && isReusedGroup(g)) : undefined;
  const reusedControlMean = reusedControl ? reusedMeanOf(reusedControl) : null;
  const refGroup = control || reusedControl;
  const reference = control && cell(control.id), comparable = !!reference && reference.n === round.plan.seeds.length && valid(control.id);
  const refMean = typeof reference?.mean === 'number' ? reference.mean : reusedControlMean;
  const groups = round.plan.groups.map((g: Data) => {
    const methodDiff = refGroup && g.id !== refGroup.id && (g.method ?? null) !== (refGroup.method ?? null)
      ? `测法不同（${g.method || '默认'} 对 ${refGroup.method || '默认'}）`
      : null;
    if (isReusedGroup(g)) {
      const mean = reusedMeanOf(g);
      const delta = !methodDiff && typeof mean === 'number' && typeof refMean === 'number' ? mean - refMean : null;
      return {
        group: g.id, version: g.version, control: !!g.control, mean, delta,
        eligible: false, guardrails: [], beatsControl: false,
        reusedFrom: g.reuse, crossCycleReference: true,
        ...(methodDiff ? { methodMismatch: methodDiff } : {}),
      };
    }
    const unpaired = isAppendedUnpaired(round, g);
    const result = cell(g.id), guardrails = guardrailsOf(g.id);
    const eligible = !unpaired && !methodDiff && comparable && valid(g.id) && result?.n === round.plan.seeds.length && guardrails.every((gr: Data) => gr.pass);
    const delta = !unpaired && !methodDiff && typeof result?.mean === 'number' && typeof refMean === 'number' ? result.mean - refMean : null;
    const passes = !unpaired && !methodDiff && delta !== null && (main.margin !== undefined
      ? main.dir === 'up' ? delta >= -main.margin : delta <= main.margin
      : main.dir === 'up' ? delta > 0 && delta >= (main.minDelta || 0) : delta < 0 && -delta >= (main.minDelta || 0));
    return { group: g.id, version: g.version, control: !!g.control, ...(groupSkip(round, g.id) ? { skipped: groupSkip(round, g.id) } : {}),
      ...(unpaired ? { unpaired: true, unpairedNote: '追加，未与已跑组时间配对' } : {}),
      ...(reusedControl ? { crossCycleReference: true } : {}),
      ...(methodDiff ? { methodMismatch: methodDiff } : {}),
      mean: result?.mean ?? null, delta, eligible, guardrails,
      // A margin asks whether the change is not meaningfully worse; otherwise a win must improve by minDelta.
      beatsControl: !unpaired && !methodDiff && !g.control && g.role !== 'baseline' && eligible && passes };
  });
  const sideBySide = !refGroup ? buildSideBySide(d, round) : [];
  return gateCompare(round, { cycle: round.n, against: control?.id || reusedControl?.id || null, metric: main?.id, dir: main?.dir, comparable, ...(absoluteOnly ? { absoluteOnly } : {}), ...(reusedControl ? { crossCycleReference: true } : {}), ...(sideBySide.length ? { sideBySide } : {}), groups, matrix: cells,
    ...(delivery ? { delivery } : {}) });
}

export function cycleLibrary(state: RsiState, d: Experiment) {
  return state.library[d.objective.projectId].filter((doc: Data) => doc.objectives.includes(d.objective.id) && doc.cycle);
}

function stopAfterConclusion(state: RsiState, d: Experiment, round: Data, compared: Data, now: number) {
  const stop = d.objective.stop;
  const target = stop?.target;
  const match = typeof target === 'string' && STOP_TARGET.exec(target);
  const metric = match && roundMetrics(d, round).items.find((m: Data) => m.id === match[1].trim() || m.name === match[1].trim());
  const adopted = round.confirmation?.status === 'confirmed' ? round.confirmation.group : 'control';
  const cell = metric && compared.matrix.find((m: Data) => m.group === adopted && m.metric === metric.id);
  const eligible = compared.groups.find((g: Data) => g.group === adopted)?.eligible;
  const reached = !screeningRound(round) && eligible && cell && typeof cell.mean === 'number' && match && (['>=', '≥'].includes(match[2]) ? cell.mean >= +match[3] : ['<=', '≤'].includes(match[2]) ? cell.mean <= +match[3] : match[2] === '>' ? cell.mean > +match[3] : cell.mean < +match[3]);
  const reason = reached ? { kind: 'target', text: `达到目标：${target}` }
    : stop?.maxCycles && d.objective.budget.used >= stop.maxCycles ? { kind: 'maxCycles', text: `已完成最多 ${stop.maxCycles} 个周期` }
    : round.report.verdict === 'sunset' ? { kind: 'sunset', text: '本周期结论：停止评估' } : null;
  if (!reason) return null;
  d.objective.stopReason = { ...reason, cycle: round.n, at: now };
  d.objective.state = 'done';
  delete d.objective.resumeTo;
  round.decision = { pick: 'same', note: reason.text, by: 'RSI', at: now };
  d.closeoutReport = buildCloseoutReport(d, now, 'RSI');
  return reason;
}

const STOP_KIND_LABEL: Record<string, string> = {
  manual: '人工结项 / 毕业',
  target: '达到目标自动结项',
  maxCycles: '达到周期上限自动结项',
  sunset: '评估建议停止',
};

const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

// Deterministic, record-grounded closeout report built purely from persisted objective/version/round records.
export function buildCloseoutReport(d: Experiment, now: number, by?: string): Data {
  const stop = d.objective.stopReason || {};
  const reasonText = typeof stop.text === 'string' && stop.text.trim() ? stop.text.trim() : '评估已结束';
  const kindLabel = (stop.kind && STOP_KIND_LABEL[stop.kind]) || '结项';
  const actor = by || stop.by || 'RSI';
  const at = typeof stop.at === 'number' ? stop.at : now;
  const rounds: Data[] = Array.isArray(d.rounds) ? d.rounds : [];
  const versions: Data[] = Array.isArray(d.versions) ? d.versions : [];
  const reportedRounds = rounds.filter((r) => r.report);
  const verdictCounts: Record<string, number> = {};
  for (const r of reportedRounds) {
    const v = r.report?.verdict;
    if (v) verdictCounts[v] = (verdictCounts[v] || 0) + 1;
  }
  const verdictSummary = Object.entries(verdictCounts).map(([k, n]) => `${k} ${n}`).join(' / ') || '暂无';

  const preds = reportedRounds.flatMap((r) => (Array.isArray(r.report?.predictions) ? r.report.predictions : []));
  const resolvedPreds = preds.filter((p: Data) => p.result && p.result !== 'unresolved');
  const hitPreds = resolvedPreds.filter((p: Data) => p.result === 'hit');
  const predText = resolvedPreds.length ? `${hitPreds.length}/${resolvedPreds.length}（${Math.round((hitPreds.length / resolvedPreds.length) * 100)}%）` : '暂无可核对预测';

  const latestReportOf = (vid: string) => [...reportedRounds].reverse().find((r) => r.version === vid)?.report;
  const dispOf = (v: Data) => v.disposition || latestReportOf(v.id)?.disposition || null;
  const tagOf = (v: Data) => v.tag || latestReportOf(v.id)?.tag || '';

  const curVer = versions.find((v) => v.id === d.objective.currentVersion) || versions.find((v) => v.current) || versions[0];
  const latestAdvance = [...versions].reverse().find((v) => dispOf(v) === 'advance');
  const verBrief = (v: Data | undefined) => {
    if (!v) return '—';
    const commit = v.commit ? `@${String(v.commit).slice(0, 7)}` : '';
    const t = tagOf(v);
    const tag = t ? ` · ${t}` : '';
    return `${v.id}${commit}${tag}`;
  };

  const comparison = championVsBaseline(d);
  const hasDistinctAdvance = !!latestAdvance && latestAdvance.id !== curVer?.id;
  const byDirection = new Map(hypothesisViews(d).filter(h => h.source.kind === 'direction')
    .map(h => [JSON.stringify([h.source.cycle, h.source.directionId, h.source.member]), h]));
  const directions = reportedRounds.flatMap(round => (round.report.directions || []).map((direction: Data) => {
    const hypothesis = byDirection.get(JSON.stringify([round.n, direction.id, direction.by]));
    const evidence = hypothesis?.referenceViews.filter((ref: Data) => ref.conclusion?.verdict)
      .reduce((latest: Data | null, ref: Data) => !latest || ref.cycle > latest.cycle ? ref : latest, null)?.conclusion;
    return {
      cycle: round.n, id: direction.id, title: direction.title, category: hypothesis?.category || direction.category || null,
      method: hypothesis?.method || direction.method || null, source: hypothesis?.methodSource || direction.source || null,
      status: hypothesis?.status || (round.decision ? round.decision.directionId === direction.id ? 'selected' : 'declined' : 'untested'),
      resultCycle: evidence?.cycle ?? null, verdict: evidence?.verdict ?? null, headline: evidence?.headline ?? null,
      rejectionReason: evidence?.rejectionReason || hypothesis?.rejectionReason || direction.rejectionReason || null,
    };
  }));

  const lines: string[] = [];
  lines.push('### 1. 结项概览');
  lines.push(`- **结项方式**：${kindLabel}（操作者：${actor}）`);
  lines.push(`- **结项说明**：${reasonText}`);
  lines.push(`- **评估目标**：${clipTitle(d.objective.goal?.statement || d.objective.name, 200, d.objective.id)}`);
  lines.push(`- **规模统计**：共 **${rounds.length}** 个周期（已出结论 ${reportedRounds.length}：${verdictSummary}），共 **${versions.length}** 个版本，预测命中率 ${predText}`);
  lines.push(`- **当前正式版本**：\`${verBrief(curVer)}\``);
  if (hasDistinctAdvance) {
    lines.push(`- **最新推进里程碑**：\`${verBrief(latestAdvance)}\`（未自动替换当前正式版）`);
  }

  lines.push('', '### 2. 核心指标对照');
  if (comparison.notice) lines.push(comparison.notice);
  const fmtCell = (value: { mean: number; spread: number | null } | null, unit: string) =>
    value ? `${short(value.mean)}${value.spread === null ? '' : ` ± ${short(value.spread)}`}${unit ? ` ${unit}` : ''}` : '—';
  for (const row of comparison.rows) {
    const scope = [row.scope.scenario, row.scope.dataset, row.scope.spec].filter(Boolean).join(' / ');
    const anchor = (point: typeof row.baseline) => point ? `${point.promotedFrom ? '采用自 ' : ''}${point.version}·C${point.cycle}·${point.group}` : '待补测';
    lines.push('', `**${[scope, comparison.metricVersion].filter(Boolean).join(' · ')}**`,
      `| 指标 | 基线（${mdCell(anchor(row.baseline))}） | 当前稳定版（${mdCell(anchor(row.champion))}） | 差值 |`, '|---|---|---|---|');
    for (const metric of row.metrics.filter(m => !m.guard)) {
      const delta = metric.delta === null ? '—' : signed(metric.delta);
      lines.push(`| ${mdCell(metric.name)} | ${mdCell(fmtCell(metric.baseline, metric.unit))} | ${mdCell(fmtCell(metric.champion, metric.unit))} | ${delta} |`);
    }
    const failed = row.metrics.filter(m => m.guard && (m.champion.guardPassed === false || m.baseline?.guardPassed === false));
    if (failed.length) lines.push(`护栏越线：${failed.map(m => m.name).join('、')}`);
  }
  const previousScale = reportedRounds.filter(r => roundMetricVersion(d, r) !== comparison.metricVersion);
  if (previousScale.length) {
    lines.push(`历史量尺记录：${previousScale.slice(-5).map(r => `${r.version}·C${r.n}·${roundMetricVersion(d, r)}`).join('、')}。`);
  }

  const milestones = versions.filter((v) => v.current || v.status === 'confirmed' || dispOf(v) === 'advance');
  if (milestones.length) {
    lines.push('');
    lines.push(`### 3. 演进里程碑（共 ${milestones.length} 个关键节点）`);
    const shown = milestones.length <= 12 ? milestones : [...milestones.slice(0, 4), ...milestones.slice(-8)];
    for (const v of shown) {
      const parent = v.parent ? ` ← ${v.parent}` : '';
      const commit = v.commit ? ` \`${String(v.commit).slice(0, 7)}\`` : '';
      const t = tagOf(v);
      const tag = t ? ` **${t}**` : '';
      const change = v.change ? `：${clipTitle(v.change, 90, '')}` : '';
      lines.push(`- **${v.id}**${parent}${commit}${v.current ? '（当前正式版）' : ''}${tag}${change}`);
    }
    if (milestones.length > shown.length) {
      lines.push(`- _（中间 ${milestones.length - shown.length} 个过渡推进节点已折叠，完整谱系见总览图。）_`);
    }
  }

  if (hasDistinctAdvance) {
    const round = [...reportedRounds].reverse().find(r => r.state === 'done' && !r.aborted
      && r.version === latestAdvance.id && r.report.disposition === 'advance');
    const groups = (round?.plan?.groups || []).filter((g: Data) => g.version === latestAdvance.id && g.role !== 'baseline');
    if (round && groups.length === 1) {
      const cells = matrix(d, round).filter((cell: Data) => cell.group === groups[0].id && Number.isFinite(cell.mean));
      const measure = roundMetrics(d, round);
      if (cells.length) lines.push(`- 推进版本 ${latestAdvance.id}·C${round.n}·${measure.version} 实测：${cells.map((cell: Data) => {
        const metric = measure.items.find((m: Data) => m.id === cell.metric);
        return `${metric?.name || cell.metric} ${fmtCell({ mean: cell.mean, spread: cell.spread }, metric?.unit || '')}`;
      }).join('、')}`);
    }
  }

  const rollbackVerIds = new Set(reportedRounds.filter((r) => r.report?.verdict === 'rollback').map((r) => r.version));
  const pruned = versions.filter((v) => !v.current && (dispOf(v) === 'dead_end' || v.status === 'rejected' || rollbackVerIds.has(v.id)));
  if (pruned.length) {
    lines.push('');
    lines.push(`### 4. 已验证淘汰路线与避坑清单（共 ${pruned.length} 项）`);
    for (const v of pruned.slice(-15)) {
      const parent = v.parent ? `（自 ${v.parent} 分出）` : '';
      const t = tagOf(v);
      const tag = t ? ` **${t}**` : '';
      const rMatch = latestReportOf(v.id);
      const detail = t ? '' : (rMatch?.headline ? `：${clipTitle(rMatch.headline, 90, '')}` : v.change ? `：${clipTitle(v.change, 90, '')}` : '');
      lines.push(`- **${v.id}**${parent}${tag}${detail}`);
    }
  }

  if (reportedRounds.length) {
    lines.push('');
    lines.push('### 5. 近期周期结论摘录');
    for (const r of reportedRounds.slice(-5)) {
      lines.push(`- **C${r.n}**（${r.version} · \`${r.report.verdict}\`）：${clipTitle(r.report.headline || r.report.summary || '', 120, '')}`);
    }
  }
  if (directions.length) {
    const statusLabels: Record<string, string> = { positive: '通过判据', negative: '负结果', tested: '已验证', blocked: '运行受阻',
      incomplete: '证据不足', archived: '已搁置', declined: '未采纳', selected: '已选待验证', untested: '待验证', working: '验证中' };
    lines.push('', '### 6. 优化方向与实测结论', '| 来源周期 | 方向 / 方法 | 状态 | 实测结论 / 淘汰依据 |', '|---|---|---|---|');
    for (const direction of directions) {
      const label = [direction.category, direction.method || direction.title].filter(Boolean).join(' / ');
      const source = direction.source ? ` [${direction.source}]` : '';
      const evidence = [direction.resultCycle !== null ? `C${direction.resultCycle}` : null, direction.headline, direction.rejectionReason].filter(Boolean).join(' · ');
      lines.push(`| C${direction.cycle} | ${mdCell(label + source)} | ${statusLabels[direction.status]} | ${mdCell(evidence || '—')} |`);
    }
  }
  const repairs: Data[] = Array.isArray(d.repairs) ? d.repairs : [];
  if (repairs.length) {
    lines.push('');
    lines.push(`- **自动修复记录**：共 ${repairs.length} 次（最近：${repairs.slice(-3).map((x) => `${x.version}「${clipTitle(x.signature || '', 40, '')}」`).join('；')}）`);
  }

  return {
    at,
    by: actor,
    kind: stop.kind || 'manual',
    cycle: stop.cycle ?? (rounds.length ? rounds[rounds.length - 1].n : d.objective.round || 0),
    reason: reasonText,
    stats: {
      rounds: rounds.length,
      concludedRounds: reportedRounds.length,
      versions: versions.length,
      milestones: milestones.length,
      pruned: pruned.length,
      currentVersion: curVer?.id || null,
      latestAdvanceVersion: latestAdvance?.id || null,
      predictionsHit: hitPreds.length,
      predictionsResolved: resolvedPreds.length,
    },
    championVsBaseline: comparison,
    directions,
    markdown: lines.join('\n'),
  };
}

// Directions a member proposes for a cycle: distinct k, title and why; kind, target and baseVersion optional; cites must name an earlier cycle when there is one.
function badOptions(state: RsiState, d: Experiment, options: unknown, cycle: number): boolean {
  const previous = cycleLibrary(state, d).filter((doc: Data) => doc.cycle < cycle);
  return !Array.isArray(options) || !options.length || options.some((o: unknown) => !record(o) || !text(o.k) || !text(o.title) || !text(o.why)
      || hypothesisFieldsIssue(d, o, cycle)
      || o.target !== undefined && !text(o.target)
      || o.baseVersion !== undefined && (!text(o.baseVersion) || !d.versions.some((v: Data) => v.id === o.baseVersion.trim()))
      || o.expect !== undefined && !(record(o.expect) && Number.isFinite(+o.expect.lo) && Number.isFinite(+o.expect.hi) && +o.expect.lo <= +o.expect.hi
        && (o.expect.metric === undefined || d.metrics.items.some((m: Data) => m.id === o.expect.metric)))
      || o.cites !== undefined && (!Array.isArray(o.cites) || o.cites.some((id: unknown) => !text(id) || !state.library[d.objective.projectId].some((doc: Data) => doc.id === id)))
      || previous.length && !o.cites?.some((id: string) => previous.some((doc: Data) => doc.id === id)))
    || new Set(options.map((o: Data) => o.k)).size !== options.length;
}
export const signed = (x: number) => (x >= 0 ? '+' : '') + short(x);
// A direction may predict how its version changes a metric (the main one by default) against the same cycle's control: expect {lo, hi}.
const directionsFrom = (d: Experiment, options: Data[], member: Data, taken: string[]) => options.map((o: Data) => {
  const metric = record(o.expect) ? o.expect.metric || d.metrics.items.find((m: Data) => !m.guard)?.id : null;
  const predict = metric ? { metric, lo: +o.expect.lo, hi: +o.expect.hi } : null;
  const baseVersion = text(o.baseVersion) ? o.baseVersion.trim() : undefined;
  return { id: taken.includes(o.k) ? `${o.k}-${member.catId}` : o.k, title: o.title, why: o.why, ...(text(o.kind) ? { kind: o.kind } : {}), ...(text(o.target) ? { target: o.target.trim() } : {}),
    ...(baseVersion ? { baseVersion } : {}), ...hypothesisFields(o),
    by: member.catId, model: member.model, expect: predict ? `${metric} ${signed(predict.lo)} ~ ${signed(predict.hi)}` : '', ...(predict ? { predict } : {}), cites: o.cites || [] };
});

// Pure RSI experimental lineage parent resolution (independent of git commit topology).
// Priority: explicit baseVersion > direction/request baseVersion > currentVersion (direct fix) >
// lastRound.version (when continuing a non-dead-end branch) > nearest viable ancestor along RSI's own lineage (when backtracking from a dead-end) > currentVersion.
export function resolveRsiParent(d: Experiment, lastRound: Data | undefined, explicitBaseVersion?: string, direct?: boolean): string {
  if (explicitBaseVersion && d.versions.some((v: Data) => v.id === explicitBaseVersion)) return explicitBaseVersion;
  if (d.versionRequest?.baseVersion && d.versions.some((v: Data) => v.id === d.versionRequest.baseVersion)) return d.versionRequest.baseVersion;
  if (direct) return d.objective.currentVersion;
  const startId = lastRound?.version;
  if (!startId || !d.versions.some((v: Data) => v.id === startId)) return d.objective.currentVersion;

  const byId = new Map<string, Data>(d.versions.map((v: Data) => [v.id, v]));
  const lastRoundOf = (vid: string): Data | null => {
    for (let i = d.rounds.length - 1; i >= 0; i--) {
      if (d.rounds[i].version === vid) return d.rounds[i];
    }
    return null;
  };
  const isDeadEnd = (v: Data): boolean => {
    const r = lastRoundOf(v.id);
    const disp = v.disposition || r?.report?.disposition || '';
    const verdict = r?.report?.verdict || '';
    return disp === 'dead_end' || v.status === 'rejected' || verdict === 'rollback' || verdict === 'sunset';
  };
  const startVer = byId.get(startId)!;
  if (!isDeadEnd(startVer)) return startVer.id;

  const isViableAnchor = (v: Data): boolean => {
    if (isDeadEnd(v)) return false;
    if (v.current || v.status === 'confirmed' || !v.parent) return true;
    const r = lastRoundOf(v.id);
    const disp = v.disposition || r?.report?.disposition || '';
    if (disp === 'advance') return true;
    const verdict = r?.report?.verdict || '';
    return !!verdict && verdict !== 'insufficient';
  };
  const seen = new Set<string>([startVer.id]);
  let cur: string | null | undefined = startVer.parent;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const node = byId.get(cur);
    if (!node) break;
    if (isViableAnchor(node)) return node.id;
    cur = node.parent;
  }
  return d.objective.currentVersion;
}

// Analysts are members chosen for the role; demo placeholders (no member id, kept by objectives created before alpha.24) never act.
export const analystsOf = (d: Experiment) => d.members.filter((m) => m.role === 'analyze' && m.catId);

// Every request for directions says that a direction may predict its effect (checked by the plugin once its version runs).
const EXPECT_HINT = '方向可以带 expect {lo,hi}：你预期选了它之后，主指标相对同周期对照变化多少；版本跑完后插件自动核对，算进命中率。';

// Analysts that have not proposed within this long are left out and the conclusion goes out without them.
export const ANALYSIS_LIMIT = 20 * 60_000;
// A wake that has not even been claimed via rsi_task after this long surfaces a visible reminder card (independent of Host turn events).
export const UNCLAIMED_WAIT = 10 * 60_000;
// A conclusion nobody decides within this inside the run window goes on with its plan (FLOW §1.5: 没回应，到点用默认 / 照旧).
export const DECISION_WAIT = 30 * 60_000;

// Four significant digits, never in exponent form (0.5075000000000001 → 0.5075, 1234.567 → 1235).
export const short = (x: number) => String(Number(x.toPrecision(4)));

// A version made for a predicting direction is checked the first time it runs against a comparable control: the change of the
// predicted metric (its group mean minus the control mean) inside [lo, hi] is a hit.
function checkPredictions(d: Experiment, round: Data, compared: Data): Data[] {
  const mean = (group: string, metric: string) => compared.matrix.find((m: Data) => m.group === group && m.metric === metric)?.mean;
  const variable = round.plan.variablePrediction;
  const treatments = activeGroups(round).filter(g => !g.control && g.id !== 'control');
  // A variable direction supplies one prediction for the first active treatment in plan order.
  const groups = variable ? treatments.filter(g => g.role !== 'baseline').slice(0, 1) : treatments;
  return groups.flatMap(g => {
    const p = variable || d.versions.find((v: Data) => v.id === g.version)?.prediction;
    if (!p || p.checked) return [];
    let refId: string | null = null;
    if (Array.isArray(compared.questions) && compared.questions.length) {
      const matched = (compared.evidence || []).filter((e: Data) => e.group === g.id && e.comparable && e.reference);
      const uniqueRefs = [...new Set(matched.map((e: Data) => e.reference))];
      if (uniqueRefs.length !== 1) return [];
      refId = uniqueRefs[0] as string;
    } else {
      if (!compared.comparable || !compared.against) return [];
      refId = compared.against;
    }
    const who = `${d.members.find((m) => m.catId === p.by)?.name || p.by}：${p.text}`;
    // The scale changed and no longer has the predicted metric: say so instead of leaving the prediction unchecked forever.
    if (!roundMetrics(d, round).items.some((m: Data) => m.id === p.metric)) {
      if (!variable) p.checked = { cycle: round.n, delta: null, result: 'unresolved' };
      return [{ text: who, expect: p.expect, actual: `量尺里没有 ${p.metric}`, result: 'unresolved', by: p.by }];
    }
    if (!refId) return [];
    const value = mean(g.id, p.metric), base = mean(refId, p.metric);
    if (typeof value !== 'number' || typeof base !== 'number') return [];
    const delta = value - base, result = delta >= p.lo && delta <= p.hi ? 'hit' : 'miss';
    if (!variable) p.checked = { cycle: round.n, delta, result };
    return [{ text: variable ? `${who} · ${g.label}` : who, expect: p.expect, actual: `${p.metric} ${signed(delta)}`, result, by: p.by }];
  });
}

export function conclude(state: RsiState, d: Experiment, input: Data, now: number) {
  const round = d.rounds.find((r: Data) => r.n === input.cycle && r.state === 'evaluating');
  if (!round) return { error: 'Cycle is not awaiting evaluation' };
  const blocks = parseDataBlocks(input.dataBlocks);
  if (blocks.error) return { error: blocks.error };
  // With analysts the evaluator judges the cycle and may leave the directions to them.
  const analysts = analystsOf(d), options = input.options === undefined && analysts.length ? [] : input.options;
  if (!['baseline', 'keep', 'tune', 'rollback', 'sunset', 'insufficient'].includes(input.verdict)
    || !(text(input.findings) || Array.isArray(input.findings) && input.findings.length && input.findings.every(text))
    || (!analysts.length || options.length) && badOptions(state, d, options, round.n)) return { error: 'Provide verdict, findings and distinct options {k,title,why,kind?,target?,cites?}; cite previous cycle library entries when available' };
  if (input.disposition !== undefined && !['advance', 'dead_end'].includes(input.disposition)) {
    return { error: 'disposition must be "advance" or "dead_end"' };
  }
  const reasonIssue = hypothesisFieldsIssue(d, { rejectionReason: input.rejectionReason });
  if (reasonIssue) return { error: reasonIssue };
  const rejectionReason = input.rejectionReason?.trim();
  const disposition = input.disposition as ('advance' | 'dead_end' | undefined);
  let tag: string | undefined;
  if (input.tag !== undefined) {
    if (typeof input.tag !== 'string' || !input.tag.trim() || input.tag.trim().length > 32) {
      return { error: 'tag must be a non-empty string of at most 32 characters' };
    }
    tag = input.tag.trim();
  }
  const findings = Array.isArray(input.findings) ? input.findings.join('\n') : input.findings, compared = comparison(d, round), slices = sliceMatrix(d, round);
  const member = d.members.find((m) => m.role === 'evaluate')!, { matrix: cells, ...compare } = compared;
  const comparisons = Array.isArray(input.comparisons)
    ? input.comparisons.filter((c: unknown) => record(c) && text(c.title) && record(c.before) && record(c.after)).map((c: Data, i: number) => ({
      id: text(c.id) ? c.id : `cmp-${round.n}-${i + 1}`,
      title: c.title,
      kind: ['chart', 'visual', 'artifact'].includes(c.kind) ? c.kind : 'visual',
      note: typeof c.note === 'string' ? c.note : '',
      before: { label: text(c.before.label) ? c.before.label : '前一轮', kind: ['image', 'video', 'audio', 'text'].includes(c.before.kind) ? c.before.kind : (text(c.before.src) ? 'image' : 'text'), ...(text(c.before.src) ? { src: c.before.src } : {}), ...(typeof c.before.text === 'string' ? { text: c.before.text } : {}), ...(typeof c.before.width === 'number' ? { width: c.before.width } : {}), ...(typeof c.before.height === 'number' ? { height: c.before.height } : {}) },
      after: { label: text(c.after.label) ? c.after.label : '本轮', kind: ['image', 'video', 'audio', 'text'].includes(c.after.kind) ? c.after.kind : (text(c.after.src) ? 'image' : 'text'), ...(text(c.after.src) ? { src: c.after.src } : {}), ...(typeof c.after.text === 'string' ? { text: c.after.text } : {}), ...(typeof c.after.width === 'number' ? { width: c.after.width } : {}), ...(typeof c.after.height === 'number' ? { height: c.after.height } : {}) },
    }))
    : [];
  if (round.reevaluating) freezeOriginalReport(d, round);
  const isHistoricalReeval = !!round.reevaluating && (!!round.decision || d.rounds.some((x: Data) => x.n > round.n));
  if (isHistoricalReeval) {
    const prev = round.report || {};
    round.report = {
      ...prev,
      verdict: input.verdict,
      headline: findings.split('\n')[0],
      summary: findings,
      ...(blocks.data ? { dataBlocks: blocks.data } : {}),
      ...(rejectionReason !== undefined ? { rejectionReason } : {}),
      matrix: cells,
      ...(slices.length ? { slices } : {}),
      ...(disposition ? { disposition } : {}),
      ...(tag ? { tag } : {}),
      ...(comparisons.length ? { comparisons } : {}),
      compare: { ...compare, note: (compare.absoluteOnly ? '对照组已跳过，仅绝对读数。' : null) || compare.unrecomputableReason || prev.compare?.note || '仅比较本周期 control；区间为种子均值 ± 样本标准差。' },
    };
    round.stageMembers ||= {};
    round.stageMembers.eval = { catId: member.catId, name: member.name };
    round.state = 'done';
    delete round.reevaluating;
    const lib = state.library[d.objective.projectId], docId = `${d.objective.id}-cycle-${round.n}`;
    const doc = { id: docId, kind: 'feedback', title: `第 ${round.n} 周期：${round.report.headline}`, body: `${round.plan.groups.filter((g: Data) => !g.control).map((g: Data) => `${g.label} (${g.version}) ${JSON.stringify(g.vars)}`).join('\n') || '当前版本基线'}\n\n${findings}${prev.outcome || ''}`,
      objectives: [d.objective.id], cycle: round.n, tried: round.plan.groups.filter((g: Data) => !g.control), result: cycleResult(input.verdict, compared, round.confirmation || null), sources: [{ objective: d.objective.id, cycle: round.n }], state: 'confirmed', by: member.catId, at: now };
    const at = lib.findIndex((x: Data) => x.id === docId);
    if (at >= 0) lib[at] = doc; else lib.push(doc);
    const reCompareMd = formatComparisonMarkdown(d, round);
    message(state, d, now, `第 ${round.n} 周期重新分析完成 · ${input.verdict}`, `${round.report.summary}${reCompareMd ? `\n\n${reCompareMd}` : ''}`, 'conclusion');
    if (d.objective.state === 'done' && d.closeoutReport) d.closeoutReport = buildCloseoutReport(d, now, d.closeoutReport.by);
    syncObjective(state, d);
    return { ok: true, comparison: compared, confirmation: round.confirmation || null, reevaluated: true };
  }
  delete round.reevaluating;
  // Per-cycle isolation (DESIGN §0.3 第 6 条, §0.6 第 10 条): a late conclusion for an older cycle
  // records its own report/hypotheses/library note without mutating any newer cycle's plan, candidate or objective state.
  const hasNewerCycle = d.rounds.some((x: Data) => x.n > round.n);
  if (hasNewerCycle) {
    round.confirmation = null;
    round.stageMembers ||= {};
    round.stageMembers.eval = { catId: member.catId, name: member.name };
    round.report = {
      verdict: input.verdict,
      headline: findings.split('\n')[0],
      summary: findings,
      matrix: cells,
      isolated: true,
      ...(rejectionReason ? { rejectionReason } : {}),
      ...(blocks.data ? { dataBlocks: blocks.data } : {}),
      ...(slices.length ? { slices } : {}),
      ...(disposition ? { disposition } : {}),
      ...(tag ? { tag } : {}),
      ...(comparisons.length ? { comparisons } : {}),
      predictions: checkPredictions(d, round, compared),
      asks: [],
      directions: directionsFrom(d, options, member, []),
      agree: true,
      compare: { ...compare, note: compare.absoluteOnly ? '对照组已跳过，仅绝对读数。' : '仅比较本周期 control；区间为种子均值 ± 样本标准差。' },
      confirmation: null,
      outcome: '',
      attribution: { verdict: 'unresolved', primaryLayer: null, assessedLayers: [], competingLayers: [], uncertainty: 'interval', comparability: 'unchanged', reasons: [], evidence: [] },
    };
    freezeOriginalReport(d, round, now, compared);
    collectHypotheses(d, round, now);
    round.state = 'done';
    const alreadyClosed = ['done', 'retired'].includes(d.objective.state);
    if (analysts.length && !alreadyClosed) {
      round.analysis = { waiting: analysts.map((m) => m.catId), since: now };
      for (const m of analysts) enqueue(state, d, 'agent', { member: m.catId, cycle: round.n, action: 'direction', message: { title: `第 ${round.n} 周期：请给方向`,
        body: `${mention(m)} 第 ${round.n} 周期（历史周期，已有新周期）评估结论为 ${input.verdict}：${round.report.headline}。调原生 MCP 工具 rsi_task({cycle:${round.n}}) 查看后，可调 rsi_propose({cycle:${round.n}, ...}) 补充方向。${EXPECT_HINT}` } });
    } else conclusionCard(state, d, round, now, null);
    const lib = state.library[d.objective.projectId], docId = `${d.objective.id}-cycle-${round.n}`;
    const doc = { id: docId, kind: 'feedback', title: `第 ${round.n} 周期：${round.report.headline}`, body: `${round.plan.groups.filter((g: Data) => !g.control).map((g: Data) => `${g.label} (${g.version}) ${JSON.stringify(g.vars)}`).join('\n') || '当前版本基线'}\n\n${findings}`,
      objectives: [d.objective.id], cycle: round.n, tried: round.plan.groups.filter((g: Data) => !g.control), result: cycleResult(input.verdict, compared, null), sources: [{ objective: d.objective.id, cycle: round.n }], state: 'confirmed', by: member.catId, at: now };
    const at = lib.findIndex((x: Data) => x.id === docId);
    if (at >= 0) lib[at] = doc; else lib.push(doc);
    if (alreadyClosed && d.objective.state === 'done' && d.closeoutReport) {
      d.closeoutReport = buildCloseoutReport(d, now, d.closeoutReport.by);
    }
    syncObjective(state, d);
    return { ok: true, cycle: round.n, isolated: true, comparison: compared, confirmation: null, ...(round.analysis ? { analysts: round.analysis.waiting } : {}) };
  }
  const hasQuestions = Array.isArray(round.plan?.questions) && round.plan.questions.length > 0;
  const isExplore = screeningRound(round);
  const concludedRound = { ...round, state: 'done', report: { verdict: input.verdict, disposition, compare } };
  let winner: Data | undefined;
  let winnerEvidence: Data | undefined;
  let ambiguousWinners: Data[] | undefined;

  if (hasQuestions) {
    const winningEv = (compared.evidence || []).filter((e: Data) =>
      e.beats && e.eligible && !e.crossCycleReference
      && (!d.objective.currentVersion || e.referenceVersion === d.objective.currentVersion));
    if (input.candidate !== undefined) {
      if (!record(input.candidate) || !text(input.candidate.group)) {
        return { error: 'candidate must specify { group, questionId?, reference? }', status: 400 };
      }
      const matched = winningEv.filter((e: Data) =>
        e.group === input.candidate.group.trim()
        && (input.candidate.questionId === undefined || e.questionId === input.candidate.questionId)
        && (input.candidate.reference === undefined || e.reference === input.candidate.reference));
      if (!matched.length) {
        return { error: `指定的候选组 ${input.candidate.group} 未通过本轮问题的同周期同负载胜出核验`, status: 409 };
      }
      if (matched.length > 1) {
        return { error: `候选组 ${input.candidate.group} 对应多条胜出问题证据，请补充 questionId 或 reference 指明哪一条`, status: 409 };
      }
      winnerEvidence = matched[0];
    } else if (winningEv.length === 1) {
      winnerEvidence = winningEv[0];
    } else if (winningEv.length > 1) {
      // Multiple questions/workloads each record independent evidence; never blindly elect wins[0] by raw mean (DESIGN §0.3 第 8 条).
      ambiguousWinners = winningEv;
    }
    if (winnerEvidence) {
      const wg = round.plan.groups.find((g: Data) => g.id === winnerEvidence!.group);
      const currentEvidence = !d.policy.tiers || wg && tierEvidence({ ...d, rounds: [concludedRound] },
        { ...round.plan, groups: [wg] }, round.tier, undefined, round.runs).includes(round.n);
      if (!isExplore && !round.aborted && currentEvidence) {
        winner = { group: winnerEvidence.group, version: winnerEvidence.version, mean: winnerEvidence.mean };
      }
    }
  } else {
    const wins = compared.groups.filter((g: Data) => g.beatsControl).sort((a: Data, b: Data) => compared.dir === 'up' ? b.mean - a.mean : a.mean - b.mean);
    const winnerGroup = round.plan.groups.find((g: Data) => g.id === wins[0]?.group);
    const currentEvidence = !d.policy.tiers || winnerGroup && tierEvidence({ ...d, rounds: [concludedRound] },
      { ...round.plan, groups: [winnerGroup] }, round.tier, undefined, round.runs).includes(round.n);
    winner = isExplore || round.aborted || !currentEvidence ? undefined : wins[0];
  }
  // A candidate elected across workloads (before the workload check existed) is no evidence: it is
  // dropped without rejecting its version, and this cycle may elect a valid one again.
  const voidedReason = !isExplore && !round.aborted ? candidateSourceIssue(d, d.candidate) : null;
  const voided = voidedReason ? d.candidate : undefined;
  if (voided) {
    delete d.candidate;
    const stale = d.versions.find((v: Data) => v.id === voided.version);
    if (stale?.status === 'candidate') stale.status = 'proposed';
  }
  const candidate = d.candidate;
  let confirmation: Data | null = null;
  const hadReservedSeeds = Array.isArray(round.plan.reservedSeeds) && round.plan.reservedSeeds.length > 0;
  const { reservedSeeds: _dropReserved, explicitSeeds, requiresExplicitPlan: _dropReq, cycleVars: _dropCycleVars, workloadVars: _dropWorkloadVars, dataBlocks: _dropDataBlocks, rerunOf: _dropRerunOf, variablePrediction: _dropPrediction, slotsAA: _dropSlotsAA, slotPolicy: _dropSlotPolicy, frozen: _dropFrozen, questions: _dropQuestions, ...rawBasePlan } = round.plan;
  const basePlan: Data = { ...rawBasePlan, ...(Array.isArray(rawBasePlan.groups) ? { groups: stripAppendedGroups(rawBasePlan.groups) } : {}) };
  if (explicitSeeds) basePlan.requiresExplicitPlan = 'explicitSeeds';
  if (!isExplore && !round.aborted && candidate) {
    const group = round.plan.groups.find((g: Data) => g.confirm && g.version === candidate.version && JSON.stringify(g.vars) === JSON.stringify(candidate.vars));
    const source = d.rounds.find((r: Data) => r.n === candidate.cycle), sourceGroup = source?.plan?.groups?.find((g: Data) => g.id === candidate.id);
    const baseVersion = d.versions.find((v: Data) => v.id === candidate.version);
    const evRef = candidate.evidence?.questionId && candidate.evidence?.reference ? candidate.evidence : null;
    const nextVars = adoptedVars(baseVersion, candidate, round, !!evRef);
    const expectedRefId = evRef?.reference || 'control';
    const refGroup = round.plan.groups.find((g: Data) => g.id === expectedRefId);
    const confirmPair = evRef && Array.isArray(compared.evidence)
      ? compared.evidence.find((e: Data) => e.questionId === evRef.questionId && e.group === group?.id && e.reference === expectedRefId)
      : null;
    // A re-test that is not comparable here, or not on the candidate's own workload, says nothing either way.
    const workload = group ? compared.groups.find((g: Data) => g.group === group.id)?.workload || (source ? workloadChange(source, sourceGroup, round, group) : null) : null;
    const configDrift = !workload && group && baseVersion ? adoptionConfigIssue(d, baseVersion, round, group, nextVars, !!evRef) : null;
    const conditionDrift = evRef ? confirmationConditionIssue(d, source, round, candidate, group, refGroup) : null;
    const pairReason = confirmPair?.conditionDrift || confirmPair?.workload || confirmPair?.diffReason || null;
    const reason = workload || configDrift || conditionDrift || pairReason;
    const missing = !group || !compared.comparable || !!reason || !!groupSkip(round, group.id)
      || (evRef ? (!refGroup || !!groupSkip(round, refGroup.id) || !confirmPair || !confirmPair.comparable) : false)
      || activeRuns(round).some((r: Data) => (r.group === expectedRefId || r.group === group?.id) && r.error?.kind === 'env');
    const pairBeats = evRef
      ? !!(confirmPair && confirmPair.eligible === true && confirmPair.beats === true && !confirmPair.crossCycleReference)
      : (winner?.group === group?.id);
    const holds = !missing && !!group && pairBeats && round.plan.seeds.every((s: number) => !candidate.seeds.includes(s))
      && (!d.policy.tiers || tierEvidence(d, { ...round.plan, groups: [group] }, round.tier, undefined, activeRuns(round)).includes(candidate.cycle));
    confirmation = { status: holds ? 'confirmed' : missing ? 'insufficient' : 'rejected', group: group?.id, version: candidate.version, selectedCycle: candidate.cycle, cycle: round.n, ...(evRef ? { evidence: evRef } : {}), ...(reason ? { reason } : {}) };
    if (holds) {
      let version = baseVersion;
      if (version.id === d.objective.currentVersion) {
        version = { ...version, id: `v${d.versions.length + 1}`, parent: version.id, current: false, change: candidate.label, at: now };
        delete version.worktree;
        inheritExecutionRevision(version);
        delete version.role;
        d.versions.push(version);
      }
      const interval = compared.matrix.find((m: Data) => m.group === group.id && m.metric === compared.metric);
      Object.assign(version, { vars: nextVars, ...(candidate.hypothesisId ? { hypothesisId: candidate.hypothesisId } : {}), status: 'confirmed', interval, confirmedCycle: round.n });
      for (const v of d.versions) v.current = v.id === version.id;
      recordAdoption(d, round.n, group.id, version, d.objective.currentVersion, 'automatic_confirmation', now);
      d.objective.currentVersion = version.id;
      confirmation.version = version.id; confirmation.interval = interval;
    }
    if (missing) candidate.seeds.push(...round.plan.seeds);
    else {
      if (!holds && candidate.version !== d.objective.currentVersion) d.versions.find((v: Data) => v.id === candidate.version).status = 'rejected';
      delete d.candidate;
    }
    const confirmSeedCount = d.policy.confirmSeeds || round.plan.seeds.length;
    const selected = (!workload && group) || sourceGroup || group;
    const nextTier = round.plan.tierRule?.adoption ? round.plan.tierRule.id : 'confirm', nextSeeds = freshSeeds(d, confirmSeedCount);
    d.upcoming = missing && selected ? confirmationPlan(d, basePlan, candidate, selected, nextTier, nextSeeds)
      : { ...basePlan, tier: nextTier, skipControl: false, groups: [controlGroup(d)], seeds: nextSeeds };
  } else if (winner) {
    const group = round.plan.groups.find((g: Data) => g.id === winner.group);
    const confirmSeedCount = d.policy.confirmSeeds || round.plan.seeds.length;
    const evidenceRef = winnerEvidence ? { questionId: winnerEvidence.questionId, group: winnerEvidence.group, reference: winnerEvidence.reference } : undefined;
    d.candidate = { ...group, ...(evidenceRef ? { evidence: evidenceRef } : {}), ...(round.hypothesisIds?.length === 1 ? { hypothesisId: round.hypothesisIds[0] } : {}), cycle: round.n, seeds: [...round.plan.seeds], against: d.objective.currentVersion };
    const version = d.versions.find((v: Data) => v.id === group.version);
    if (!version.current) version.status = 'candidate';
    confirmation = { status: 'candidate', group: group.id, version: group.version, cycle: round.n, ...(evidenceRef ? { evidence: evidenceRef } : {}) };
    d.upcoming = confirmationPlan(d, basePlan, d.candidate, group, round.plan.tierRule?.adoption ? round.plan.tierRule.id : 'confirm', freshSeeds(d, confirmSeedCount));
  } else {
    if (!isExplore && !round.aborted && ambiguousWinners?.length) {
      confirmation = {
        status: 'ambiguous',
        cycle: round.n,
        winners: ambiguousWinners.map((e: Data) => ({ questionId: e.questionId, group: e.group, reference: e.reference, version: e.version, delta: e.delta })),
      };
    }
    d.upcoming = { ...basePlan, ...(round.skipped ? { groups: stripAppendedGroups(activeGroups(round)) } : {}), seeds: round.plan.tierRule?.seedPolicy === 'fixed' ? [...round.plan.seeds] : freshSeeds(d, round.plan.seeds.length), ...(!explicitSeeds && hadReservedSeeds ? { requiresExplicitPlan: true } : {}) };
  }
  if (voided) confirmation = { ...(confirmation || { status: 'voided', version: voided.version, cycle: round.n }), voided: { version: voided.version, cycle: voided.cycle, reason: voidedReason } };
  round.confirmation = confirmation;
  round.stageMembers ||= {};
  round.stageMembers.eval = { catId: member.catId, name: member.name };
  // The comparison's cells are stored once, as the report's matrix.
  round.report = { verdict: input.verdict, headline: findings.split('\n')[0], summary: findings, matrix: cells,
    ...(rejectionReason ? { rejectionReason } : {}),
    ...(blocks.data ? { dataBlocks: blocks.data } : {}),
    ...(slices.length ? { slices } : {}),
    ...(disposition ? { disposition } : {}),
    ...(tag ? { tag } : {}),
    ...(comparisons.length ? { comparisons } : {}),
    predictions: checkPredictions(d, round, compared), asks: [], directions: directionsFrom(d, options, member, []), agree: true,
    compare: { ...compare, note: compare.absoluteOnly ? '对照组已跳过，仅绝对读数。' : '仅比较本周期 control；区间为种子均值 ± 样本标准差。' }, confirmation,
    attribution: { verdict: 'unresolved', primaryLayer: null, assessedLayers: [], competingLayers: [], uncertainty: 'interval', comparability: 'unchanged', reasons: [], evidence: [] } };
  freezeOriginalReport(d, round, now, compared);
  collectHypotheses(d, round, now);
  const alreadyClosed = ['done', 'retired'].includes(d.objective.state);
  round.state = 'done';
  if (!alreadyClosed) {
    if (d.objective.state === 'paused') d.objective.resumeTo = 'pending';
    else d.objective.state = 'pending';
  }
  const interval = confirmation?.interval;
  const outcome = confirmation ? `\n\n${confirmation.voided ? `原候选 ${confirmation.voided.version}（第 ${confirmation.voided.cycle} 周期）作废、不判淘汰：${confirmation.voided.reason}。` : ''}${confirmation.status === 'candidate' ? '候选：下一周期换新种子确认赢家，默认版本保持当前对照。' : confirmation.status === 'confirmed' ? `确认赢家，采用 ${confirmation.version}：${short(interval.mean)} ± ${interval.spread == null ? '无法估计' : short(interval.spread)}。` : confirmation.status === 'ambiguous' ? `本周期存在 ${confirmation.winners?.length || 0} 条独立问题胜出证据，不按整轮均值盲选唯一赢家；请在采用或下轮确认时显式指明对应问题与实验组。` : confirmation.status === 'insufficient' ? (confirmation.reason ? `复验证据不足：${confirmation.reason}；保留候选，下周期按候选原条件复验。` : '复验环境失败，证据不足；保留候选，下周期换新种子继续确认。') : confirmation.status === 'voided' ? '本周期没有可确认的胜出。' : '复验未保持改善，保留当前默认版本。'}` : '';
  // A conclusion that stops the objective asks for no direction; its stop card follows it.
  // Nor does one that leaves a winner to confirm: the next cycle is the confirmation whatever is picked.
  round.report.outcome = outcome;
  const stopped = alreadyClosed ? null : stopAfterConclusion(state, d, round, compared, now);
  if (analysts.length && !stopped && !alreadyClosed && !d.candidate) {
    // The analysts receive the same report and propose side by side; the conclusion card waits for them.
    round.analysis = { waiting: analysts.map((m) => m.catId), since: now };
    for (const m of analysts) enqueue(state, d, 'agent', { member: m.catId, cycle: round.n, action: 'direction', message: { title: `第 ${round.n} 周期：请给方向`,
      body: `${mention(m)} 评估成员的结论是 ${input.verdict}：${round.report.headline}。调原生 MCP 工具 rsi_task 看同周期对照、各组结果和之前的周期，再调 rsi_propose 交你的方向；几个分析成员的方向会署名并列，交给用户选。${EXPECT_HINT}` } });
  } else conclusionCard(state, d, round, now, stopped);
  state.library[d.objective.projectId].push({ id: `${d.objective.id}-cycle-${round.n}`, kind: 'feedback', title: `第 ${round.n} 周期：${round.report.headline}`, body: `${round.plan.groups.filter((g: Data) => !g.control).map((g: Data) => `${g.label} (${g.version}) ${JSON.stringify(g.vars)}`).join('\n') || '当前版本基线'}\n\n${findings}${outcome}`,
    objectives: [d.objective.id], cycle: round.n, tried: round.plan.groups.filter((g: Data) => !g.control), result: cycleResult(input.verdict, compared, confirmation), sources: [{ objective: d.objective.id, cycle: round.n }], state: 'confirmed', by: member.catId, at: now });
  if (alreadyClosed && d.objective.state === 'done' && d.closeoutReport) {
    d.closeoutReport = buildCloseoutReport(d, now, d.closeoutReport.by);
  }
  syncObjective(state, d);
  return { ok: true, comparison: compared, confirmation, stop: d.objective.stopReason || null, ...(round.analysis ? { analysts: round.analysis.waiting } : {}) };
}

function conclusionCard(state: RsiState, d: Experiment, round: Data, now: number, stopped?: Data | null) {
  const hasNewerCycle = d.rounds.some((x: Data) => x.n > round.n);
  const closed = !!stopped || hasNewerCycle || ['done', 'retired'].includes(d.objective.state);
  // From here the conclusion waits for your decision (a stopping, superseded or already-closed objective does not).
  if (!round.decision && !closed) round.asked = now;
  const report = round.report, nameOf = (id: string) => d.members.find((m) => m.catId === id)?.name || id, several = new Set(report.directions.map((x: Data) => x.by)).size > 1;
  const lines = report.directions.map((x: Data) => `${x.id} · ${x.title}${several ? `（${nameOf(x.by)}）` : ''}：${x.why}`);
  const missing = round.analysis?.missing || [];
  // Agreement is stated only when at least two analysts proposed: one analyst's directions cannot agree or disagree.
  const verdict = (round.analysis?.compared || 0) > 1 && !closed ? `\n\n${report.agree ? '分析成员意见一致，可以直接采纳。' : '几个分析成员意见不一致，需要你判断。'}` : '';
  const absent = missing.length ? `\n\n${missing.map(nameOf).join('、')} 没在时限内给方向。` : '';
  const checked = report.predictions.length ? `\n\n${report.predictions.map((p: Data) => `预测核对 · ${p.text}：预期 ${p.expect}，实际 ${p.actual}，${p.result === 'hit' ? '命中' : p.result === 'unresolved' ? '无法核对' : '未命中'}`).join('\n')}` : '';
  const compareMd = formatComparisonMarkdown(d, round);
  const compareBlock = compareMd ? `\n\n${compareMd}` : '';
  const explicitSeedHold = d.upcoming?.requiresExplicitPlan === 'explicitSeeds';
  const customSeedNote = !closed && !d.candidate && Array.isArray(round.plan.reservedSeeds) && round.plan.reservedSeeds.length ? '（本周期含自定义 reservedSeeds 绑定，超时不会自动照旧续跑。）' : '';
  const isolatedNote = hasNewerCycle ? '\n\n（已有更新周期，本周期结论仅归档，不改写新周期计划、候选或评估项状态；如需采用该周期版本，请按当前版本核对后通过 promote 采用。）' : '';
  message(state, d, now, `第 ${round.n} 周期结论 · ${report.verdict}`, `${report.summary}${compareBlock}${report.outcome}${checked}\n\n${lines.join('\n')}${verdict}${absent}${isolatedNote}${closed ? '' : explicitSeedHold ? '\n\n当前显式种子已使用。下一周期启动前，请在第 5 步提交新计划。' : d.candidate ? '\n\n在 RSI 页面点「今晚照旧」，下一周期跑确认。' : `\n\n在 RSI 页面选择方向。${customSeedNote}`}`, 'conclusion');
  if (stopped) message(state, d, now, stopped.text, d.closeoutReport?.markdown || `第 ${round.n} 周期结论后停止启动新周期。`, 'conclusion');
  if (!round.decision && !closed) decideAtNight(state, d, round, now);
  if (!round.decision && !closed && d.objective.projectPath && d.policy?.manager?.catId) {
    const manager = d.policy.manager;
    const pausedHint = d.objective.state === 'paused' ? '评估项当前处于暂停状态；' : '';
    const actionHint = explicitSeedHold ? '本周期的显式种子已使用，请安排第 5 步提交下一周期计划并处理本轮决策。' : d.candidate
      ? `已产生候选版本 ${d.candidate.version}，可按授权决定复验（expDecide pick="same"）、直接晋升默认版本（promote）或请主人拍板。`
      : '请调原生 MCP 工具 rsi_status 查看完整结论与各成员方向，再按授权通过 rsi_operate(op="expDecide") 拍板或转交主人。';
    enqueue(state, d, 'agent', {
      member: manager.catId,
      cycle: round.n,
      action: 'decide',
      message: {
        title: `第 ${round.n} 周期结论已就绪，请处理决策`,
        body: `${mention(manager)} 第 ${round.n} 周期结论（${report.verdict}）及方向提案已汇总完毕。${pausedHint}${actionHint}`,
      },
    });
  }
}

// Inside the run window a conclusion that starts waiting goes on by the rules declared at creation (PHASE3 §2): a candidate is
// confirmed at once; otherwise the first direction is adopted, as if picked on the page, when its kind is allowed and the analysts agree.
function decideAtNight(state: RsiState, d: Experiment, round: Data, now: number) {
  if (d.rounds.some((x: Data) => x.n > round.n)) return;
  const auto: string[] = d.policy.auto ?? AUTO.default;
  // 都等我定 leaves even a candidate's confirmation to you (or to 照旧 after DECISION_WAIT).
  if (!auto.length || d.upcoming?.requiresExplicitPlan === 'explicitSeeds' || d.objective.state !== 'pending' || !insideWindow(d.policy.schedule, now)) return;
  if (d.candidate) {
    round.decision = { pick: 'same', note: '有候选：直接换新种子复验', by: 'RSI', at: now };
    decideHypotheses(d, round, now);
    d.objective.state = 'running';
    message(state, d, now, `第 ${round.n} 周期：有候选，直接换新种子复验`, needsCycleVars(d) ? '复验计划已就绪；因已启用每轮前绑定 cycleVars 门禁，待绑定本轮参数后启动。' : '复验只换种子、不改任何东西，不用等人：下一周期跑确认。', 'plan');
    notifyAwaitingCycleVars(state, d, now, `第 ${round.n} 周期已排入候选确认计划`);
    return;
  }
  // The first analyst who proposed speaks for them (two or more must agree); without one, the evaluator's first direction.
  const firsts = analystsOf(d).map((m) => round.report.directions.find((x: Data) => x.by === m.catId)).filter(Boolean), first = firsts[0] || round.report.directions[0];
  if (!first || firsts.length > 1 && !round.report.agree || !auto.includes(first.kind)) return;
  round.decision = { pick: 'direction', directionId: first.id, note: '夜里按规则采纳', by: 'RSI', at: now };
  message(state, d, now, `第 ${round.n} 周期：夜里按规则采纳「${first.title}」`, first.why, 'plan');
  requestVersion(state, d, round, now);
}

// A pick that changes something asks the governance member for its version, whether made on the page or by the night's rules.
export function requestVersion(state: RsiState, d: Experiment, round: Data, now = Date.now()) {
  const hypothesisIds = decideHypotheses(d, round, now);
  const direction = round.report.directions.find((x: Data) => x.id === round.decision.directionId);
  if (direction?.kind === 'variable') {
    round.govSkipped = { reason: 'variable', at: now };
    const baseVersion = resolveRsiParent(d, round, direction.baseVersion);
    if (direction.predict) round.variablePrediction = { ...direction.predict, by: direction.by, text: direction.title, expect: direction.expect, direction: direction.id, cycle: round.n };

    const sourcePlan = d.upcoming || round.plan;
    d.upcoming = { ...sourcePlan, ...(Array.isArray(sourcePlan?.groups) ? { groups: stripAppendedGroups(sourcePlan.groups) } : {}), requiresExplicitPlan: 'variableDirection', hypothesisIds };
    delete d.upcoming.cycleVars;
    delete d.upcoming.workloadVars;
    delete d.upcoming.slotsAA;
    delete d.upcoming.slotPolicy;
    delete d.upcoming.frozen;
    d.objective.state = 'running';
    if (d.steps?.design) Object.assign(d.steps.design, { stale: true, redo: true });
    d.rewrites ||= {};
    d.rewrites.design = { note: `按第 ${round.n} 周期采纳的「${direction.title}」提交下一周期的分组和参数。依据：${direction.why}。候选组从 ${baseVersion} 调变量，沿用已有版本，不提交新代码。对照组与实验组应使用同口径；需要时声明快测。` };
    message(state, d, now, '治理迭代已跳过：只调变量', '下一周期进入实验准备。第 5 步提交分组、参数和种子，确认后再启动。', 'plan');
    kick(state, d.objective.id, now);
    return;
  }
  // An execution fix must not change what is measured: its version replaces the default directly instead of competing with it.
  const direct = direction?.kind === 'execution';
  const hypothesis = (d.hypotheses || []).find((h: Data) => h.source.kind === 'direction' && h.source.cycle === round.n && h.source.directionId === direction?.id && h.source.member === direction?.by);
  const baseVersion = resolveRsiParent(d, round, direction?.baseVersion, direct);
  d.versionRequest = { cycle: round.n, since: now, decision: round.decision, ...(hypothesis ? { hypothesisId: hypothesis.id } : {}), title: direction?.title || round.decision.note || round.decision.pick, baseVersion, ...(direct ? { direct } : {}),
    ...(direction?.predict ? { prediction: { ...direction.predict, by: direction.by, text: direction.title, expect: direction.expect, direction: direction.id, cycle: round.n } } : {}) };
  d.objective.state = 'running';
  const member = d.members.find((m) => m.role === 'iterate')!;
  enqueue(state, d, 'agent', { member: member.catId, cycle: round.n, action: 'version',
    message: { title: '准备下一个版本', body: `${mention(member)} 按「${d.versionRequest.title}」出下一个版本（谱系父版本默认 ${baseVersion}，如改换分支起点请在 rsi_version 显式传 baseVersion）。${direct ? '这是执行修复：不和当前版本对比，登记为该版本的执行修订，所以只修执行，不改训练和评测。' : ''}先调原生 MCP 工具 rsi_task，改项目并提交 git 后调 rsi_version。${WORKTREE}` } });
  syncObjective(state, d);
}

// An analyst's directions join the report; the last one (or the time limit) sends the conclusion card.
export function propose(state: RsiState, d: Experiment, input: Data, catId: string, now: number) {
  const round = d.rounds.find((r: Data) => r.n === input.cycle && r.analysis?.waiting.includes(catId));
  if (!round) return { error: 'This cycle is not waiting for your directions', status: 409 };
  if (badOptions(state, d, input.options, round.n)) return { error: 'Provide distinct options {k,title,why,kind?,target?,cites?}; cite previous cycle library entries when available' };
  const blocks = parseDataBlocks(input.dataBlocks);
  if (blocks.error) return { error: blocks.error };
  if (blocks.data) round.report.directionData = { ...round.report.directionData, [catId]: blocks.data };
  round.report.directions.push(...directionsFrom(d, input.options, d.members.find((m) => m.catId === catId)!, round.report.directions.map((x: Data) => x.id)));
  round.analysis.waiting = round.analysis.waiting.filter((id: string) => id !== catId);
  if (!round.analysis.waiting.length) finishAnalysis(state, d, round, now);
  syncObjective(state, d);
  return { ok: true, waiting: round.analysis.waiting.length };
}

// The analysts agree when their first directions change the same thing in the same way (same kind and target); without a target there is nothing to compare.
// Nobody decided in time: the plan the conclusion set goes on — a candidate is confirmed, otherwise the same groups run again on fresh seeds. Nothing is changed.
export function decideByDefault(state: RsiState, d: Experiment, round: Data, now: number) {
  if (d.rounds.some((x: Data) => x.n > round.n)) return;
  if ((Array.isArray(round.plan?.reservedSeeds) && round.plan.reservedSeeds.length && !d.candidate) || d.upcoming?.requiresExplicitPlan || d.policy?.requireCycleVars || d.upcoming && tierOf(d, d.upcoming)?.requireCycleVars) return;
  round.decision = { pick: 'same', note: `${DECISION_WAIT / 60_000} 分钟没人回应，按当前计划继续`, by: 'RSI', at: now };
  decideHypotheses(d, round, now);
  d.objective.state = 'running';
  message(state, d, now, `第 ${round.n} 周期：没人回应，按当前计划继续`, d.candidate ? '下一周期换新种子复验候选。' : '下一周期按同样的组换新种子再跑一轮，不改任何东西。下一个结论出来时可以再选方向。', 'plan');
  syncObjective(state, d);
}

export function finishAnalysis(state: RsiState, d: Experiment, round: Data, now: number) {
  collectHypotheses(d, round, now);
  const missing = round.analysis.waiting;
  round.analysis = { ...round.analysis, waiting: [], missing };
  const firsts = analystsOf(d).filter((m) => !missing.includes(m.catId!)).map((m) => round.report.directions.find((x: Data) => x.by === m.catId)).filter(Boolean);
  round.analysis.compared = firsts.length;
  round.stageMembers ||= {};
  round.stageMembers.discuss = analystsOf(d).filter((m) => !missing.includes(m.catId!)).map((m) => ({ catId: m.catId, name: m.name }));
  round.report.agree = firsts.length < 2 || firsts.every((x: Data) => x.kind && x.target && x.kind === firsts[0].kind && x.target === firsts[0].target);
  conclusionCard(state, d, round, now);
  syncObjective(state, d);
}

// The run window that closed last with what happened in it (cycles started, the schedule's decisions, repairs), until it is summarized; null when nothing did.
export function nightDue(d: Experiment, now: number) {
  const end = windowEnd(d.policy.schedule, now);
  if (!d.objective.projectPath || !end || d.digestAt === end) return null;
  const start = windowStart(d.policy.schedule, end), inside = (at: number) => at >= start && at < end;
  const night = { start, end, cycles: d.rounds.filter((r: Data) => inside(r.start)), decided: d.rounds.filter((r: Data) => r.decision?.by === 'RSI' && inside(r.decision.at)), repairs: (d.repairs || []).filter((x: Data) => inside(x.at)) };
  return night.cycles.length || night.decided.length || night.repairs.length ? night : null;
}

// The morning summary (PHASE3 §4), once per window: built from the records alone, never from what members wrote.
export function nightDigest(state: RsiState, d: Experiment, now: number) {
  const night = nightDue(d, now);
  if (!night) return;
  d.digestAt = night.end;
  const repairLabel = (version: string, rev?: number) => rev ? `${version} r${rev}` : version;
  const outcome = (r: Data) => r.report ? `${r.report.verdict} · ${r.report.headline}` : r.state === 'repaired' ? `已修复，由 ${repairLabel(r.repairedBy, r.govRevision?.rev)} 重跑`
    : ({ evaluating: r.runs.some((u: Data) => u.state === 'failed') ? '运行失败，交给评估' : '跑完，等结论', repairing: '运行失败，正在修', interrupted: '被插件重启打断' } as Data)[r.state] || '还在跑';
  // The decision that stopped the objective is told under 现在, not counted as 照旧.
  const same = night.decided.filter((r: Data) => r.decision.pick === 'same' && r.n !== d.objective.stopReason?.cycle).length;
  const own = [same && `照旧 ${same} 次`, ...night.decided.filter((r: Data) => r.decision.pick === 'direction')
    .map((r: Data) => `按规则采纳「${r.report.directions.find((x: Data) => x.id === r.decision.directionId).title}」`)].filter(Boolean).join('；');
  const waiting = d.rounds.find((r: Data) => r.report && !r.decision && !r.analysis?.waiting.length), ask = d.versionRequest;
  const status = d.objective.state === 'done' ? `已结束（${d.objective.stopReason.text}）` : waiting ? `第 ${waiting.n} 周期的结论等你定`
    : ask ? `等 ${d.members.find((m) => m.role === 'iterate')!.name} ${ask.repair ? `修第 ${ask.cycle} 周期的运行失败` : `按「${ask.title}」出版本`}` : d.upcoming?.requiresExplicitPlan === 'variableDirection' ? '等实验准备提交下一周期计划' : '';
  const opened = new Date(night.start);
  message(state, d, now, `夜间总结 · ${opened.getMonth() + 1}月${opened.getDate()}日`, [night.cycles.map((r: Data) => `第 ${r.n} 周期（${r.version}）：${outcome(r)}`).join('\n'),
    own && `夜里自己定的：${own}`, night.repairs.map((x: Data) => `${repairLabel(x.version, x.revision)} 修了「${x.signature}」`).join('\n'), status && `现在：${status}`].filter(Boolean).join('\n\n'), 'digest');
}

const evalUnclaimed = (r: Data, now: number) => r.state === 'evaluating' && !r.invocationId && !r.evalStalledNotified && !!(r.evalAskedAt || r.end) && now - (r.evalAskedAt || r.end) > UNCLAIMED_WAIT;
const versionUnclaimed = (d: Experiment, now: number) => !!d.versionRequest && !d.versionRequest.invocationId && !d.versionRequest.stalledNotified && !!d.versionRequest.since && now - d.versionRequest.since > UNCLAIMED_WAIT;
const unclaimedAnalysts = (r: Data, now: number) => r.analysis?.waiting?.length && !r.analysis.unclaimedNotified && !!(r.analysis.askedAt || r.analysis.since) && now - (r.analysis.askedAt || r.analysis.since) > UNCLAIMED_WAIT
  ? (r.analysis.waiting as string[]).filter((id) => !r.analysis.turns?.[id])
  : [];

export function hasUnclaimed(d: Experiment, now: number): boolean {
  if (!d.objective.projectPath || ['done', 'retired', 'paused'].includes(d.objective.state)) return false;
  return versionUnclaimed(d, now) || d.rounds.some((r: Data) => evalUnclaimed(r, now) || unclaimedAnalysts(r, now).length > 0);
}

// Self-contained stalled-wake detection: surfaces a visible reminder card once per dispatch when a member has not called rsi_task after UNCLAIMED_WAIT.
export function warnUnclaimed(state: RsiState, d: Experiment, now: number) {
  if (!d.objective.projectPath || ['done', 'retired', 'paused'].includes(d.objective.state)) return;
  const nameOf = (id: string) => d.members.find((m) => m.catId === id)?.name || id;
  const hint = '可能遭遇唤醒失败或连接中断；可在 RSI 页面点「重新触发」，或让该成员直接调用原生 MCP 工具 rsi_task 继续。';
  for (const r of d.rounds) {
    if (evalUnclaimed(r, now)) {
      r.evalStalledNotified = true;
      const who = d.members.find((m) => m.role === 'evaluate')?.name || '评估成员';
      message(state, d, now, `第 ${r.n} 周期评估：${who} 派发 ${UNCLAIMED_WAIT / 60_000} 分钟仍未认领`, hint, 'failed');
    }
    const missed = unclaimedAnalysts(r, now);
    if (missed.length) {
      r.analysis.unclaimedNotified = true;
      message(state, d, now, `第 ${r.n} 周期方向讨论：${missed.map(nameOf).join('、')} 派发 ${UNCLAIMED_WAIT / 60_000} 分钟仍未认领`, hint, 'failed');
    }
  }
  if (versionUnclaimed(d, now)) {
    d.versionRequest.stalledNotified = true;
    const who = d.members.find((m) => m.role === 'iterate')?.name || '治理执行成员';
    message(state, d, now, `第 ${d.versionRequest.cycle} 周期出版本：${who} 派发 ${UNCLAIMED_WAIT / 60_000} 分钟仍未认领`, hint, 'failed');
  }
}
