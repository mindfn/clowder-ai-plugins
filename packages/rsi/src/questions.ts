import { armIdentity, frozenRevisionFor } from './arms.js';
import { isAppendedUnpaired, isReusedGroup, groupSkip } from './groups.js';
import { fingerprint, plannedParameters, resourceKeys, scientific } from './parameters.js';
import { record, text } from './store.js';
import { executionVersion, readVersionConfigSync } from './versions.js';
import { workloadMismatch, workloadOf } from './workload.js';
import type { Data, Experiment } from './types.js';

export interface CycleQuestion {
  id: string;
  key: string;
  reference: unknown;
  label?: string;
}

const MAX_QUESTIONS = 16;
const MAX_KEY_LEN = 64;
const MAX_LABEL_LEN = 200;

const sameVal = (a: unknown, b: unknown): boolean =>
  a === undefined || b === undefined ? a === b : fingerprint({ v: a }) === fingerprint({ v: b });

const fmtVal = (value: unknown): string =>
  value === undefined ? '未写' : typeof value === 'string' ? value : JSON.stringify(value);

export function validQuestions(questions: unknown): boolean {
  if (questions === undefined) return true;
  if (!Array.isArray(questions) || questions.length > MAX_QUESTIONS) return false;
  const ids = new Set<string>();
  for (const q of questions) {
    if (!record(q)) return false;
    if (!text(q.key) || q.key.trim().length > MAX_KEY_LEN) return false;
    if (q.reference === undefined) return false;
    if (q.id !== undefined) {
      if (!text(q.id) || !/^[a-zA-Z0-9_-]{1,64}$/.test(q.id.trim())) return false;
      if (ids.has(q.id.trim())) return false;
      ids.add(q.id.trim());
    }
    if (q.label !== undefined && (!text(q.label) || q.label.trim().length > MAX_LABEL_LEN)) return false;
  }
  return true;
}

export function normalizeQuestions(raw: unknown): { questions?: CycleQuestion[] } | { error: string; status: number } {
  if (raw === undefined || raw === null) return {};
  if (!Array.isArray(raw)) return { error: 'questions must be an array', status: 400 };
  if (!raw.length) return {};
  if (raw.length > MAX_QUESTIONS) return { error: `At most ${MAX_QUESTIONS} questions are allowed per cycle`, status: 400 };
  const usedIds = new Set<string>();
  const out: CycleQuestion[] = [];
  for (let i = 0; i < raw.length; i++) {
    const q = raw[i];
    if (!record(q)) return { error: `Question ${i + 1} must be an object`, status: 400 };
    const key = text(q.key) ? q.key.trim() : '';
    if (!key || key.length > MAX_KEY_LEN) return { error: `Question ${i + 1} requires a non-empty key (<= ${MAX_KEY_LEN} chars)`, status: 400 };
    if (q.reference === undefined) return { error: `Question ${i + 1} (${key}) requires a reference value`, status: 400 };
    let id = text(q.id) ? q.id.trim() : '';
    if (id && !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return { error: `Invalid question id ${JSON.stringify(q.id)}`, status: 400 };
    if (!id) {
      let seq = i + 1;
      while (usedIds.has(`q${seq}`)) seq++;
      id = `q${seq}`;
    }
    if (usedIds.has(id)) return { error: `Duplicate question id ${JSON.stringify(id)}`, status: 400 };
    usedIds.add(id);
    if (q.label !== undefined && (!text(q.label) || q.label.trim().length > MAX_LABEL_LEN)) {
      return { error: `Question ${id} label must be a non-empty string (<= ${MAX_LABEL_LEN} chars)`, status: 400 };
    }
    out.push({
      id,
      key,
      reference: structuredClone(q.reference),
      ...(text(q.label) ? { label: q.label.trim() } : {}),
    });
  }
  return { questions: out };
}

export function validGroupNotes(notes: unknown): boolean {
  if (notes === undefined) return true;
  if (typeof notes === 'string') return notes.length <= 1000;
  if (!record(notes)) return false;
  const entries = Object.entries(notes);
  return entries.length <= 32 && entries.every(([k, v]) => k.length > 0 && k.length <= 64 && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') && String(v).length <= 400);
}

// Workload, method, resources, and remarks can NEVER be comparison axes (DESIGN §0.3 第 2、8 条).
export function questionKeyBlockReason(d: Experiment, plan: Data, key: string): string | null {
  if (key === 'dataset') return '不同测试集是不同负载，不比较';
  if (key === 'spec') return '不同规格是不同负载，不比较';
  const workloadVars: string[] = plan?.frozen?.workloadVars ?? d.executor?.workloadVars ?? [];
  if (workloadVars.includes(key)) return `不同负载，不比较（${key} 为执行器登记的负载变量，永不作比较项）`;
  if (key === 'method') return '测法不能作比较项（仅相同测法可比较）';
  if (key === 'notes' || key === 'note') return '备注不是实验条件，不能作比较项';
  const resources = resourceKeys(plan || {});
  if (resources.includes(key) || ['seed', 'tier', 'reservedSeeds', 'pairedPlan'].includes(key)) {
    return `资源或调度参数 ${key} 不属于实验条件，不能作比较项`;
  }
  return null;
}

function versionOf(d: Experiment, group: Data): Data | undefined {
  const id = group.version || d.objective?.currentVersion;
  return d.versions?.find((v: Data) => v.id === id);
}

function versionDefaults(d: Experiment, ver: Data | undefined): Data {
  if (!ver) return {};
  const cfg = record(ver.config)
    ? ver.config
    : typeof ver.config === 'string'
      ? (readVersionConfigSync(d, ver, executionVersion(ver)) || {})
      : {};
  return { ...cfg, ...(record(ver.vars) ? ver.vars : {}) };
}

// Effective scientific variables for a group (excluding resource/protocol keys).
// When comparing across versions (key === 'version'), version defaults/config belong to the version itself (DESIGN §0.3 第 2 条),
// so only explicit group/plan scientific overrides that differ from the version's own defaults are compared across the two arms.
function comparableVars(d: Experiment, plan: Data, group: Data, compareVersion: boolean): Data {
  const resources = resourceKeys(plan || {});
  const ver = versionOf(d, group);
  const defaults = versionDefaults(d, ver);
  const explicit: Data = {
    ...(group.vars ?? group.overrides),
    ...(record(plan?.workloadVars) ? plan.workloadVars : {}),
    ...plan?.cycleVars,
  };
  if (compareVersion) {
    const netOverrides = Object.fromEntries(
      Object.entries(explicit).filter(([k, v]) => !Object.hasOwn(defaults, k) || !sameVal(defaults[k], v)),
    );
    return scientific(netOverrides, resources);
  }
  return scientific({ ...defaults, ...explicit }, resources);
}

export function groupKeyValue(d: Experiment, plan: Data, group: Data, key: string): unknown {
  if (key === 'version') return group.version || d.objective?.currentVersion;
  if (key === 'dataset') return ({ ...plan?.comparison, ...group?.comparison }).dataset;
  if (key === 'spec') return ({ ...plan?.comparison, ...group?.comparison }).spec;
  if (key === 'method') return group.method ?? d.executor?.method ?? null;
  const vars = comparableVars(d, plan, group, false);
  return vars[key];
}

// Returns the list of condition differences between `group` and `reference` OUTSIDE of `questionKey`,
// checking workload first through the single shared workload gate (DESIGN §0.3 第 8 条).
export function nonQuestionConditionDiffs(
  d: Experiment,
  round: Data,
  group: Data,
  reference: Data,
  questionKey: string,
): { workload: string | null; others: string[] } {
  const workload = workloadMismatch(round, group, reference, d);
  const others: string[] = [];
  const gMethod = group.method ?? null;
  const rMethod = reference.method ?? null;
  if (gMethod !== rMethod) {
    others.push(`测法不同（${gMethod || '默认'} 对 ${rMethod || '默认'}）`);
  }
  const compareVersion = questionKey === 'version';
  const gVer = group.version || d.objective?.currentVersion;
  const rVer = reference.version || d.objective?.currentVersion;
  if (!compareVersion && gVer !== rVer) {
    others.push(`版本不同（${gVer} 对 ${rVer}）`);
  }
  const workloadKeys = new Set<string>(round.plan?.frozen?.workloadVars ?? d.executor?.workloadVars ?? []);
  const gVars = comparableVars(d, round.plan, group, compareVersion);
  const rVars = comparableVars(d, round.plan, reference, compareVersion);
  const allKeys = [...new Set([...Object.keys(gVars), ...Object.keys(rVars)])].sort();
  for (const k of allKeys) {
    if (k === questionKey || workloadKeys.has(k)) continue;
    if (!sameVal(gVars[k], rVars[k])) {
      others.push(`${k} 不同（${fmtVal(gVars[k])} 对 ${fmtVal(rVars[k])}）`);
    }
  }
  return { workload, others };
}

function buildMissingReference(d: Experiment, round: Data, group: Data, question: CycleQuestion): Data {
  const wl = workloadOf(round, group, d);
  const targetVer = question.key === 'version' ? String(question.reference) : (group.version || d.objective?.currentVersion);
  const nextVars = structuredClone(group.vars ?? group.overrides ?? {});
  if (question.key !== 'version') nextVars[question.key] = structuredClone(question.reference);
  const parts: string[] = [targetVer];
  if (wl.dataset) parts.push(wl.dataset);
  if (wl.spec) parts.push(wl.spec);
  for (const [k, v] of Object.entries(wl.vars || {})) {
    if (!Object.hasOwn(nextVars, k)) parts.push(`${k}=${fmtVal(v)}`);
  }
  for (const [k, v] of Object.entries(nextVars).sort(([a], [b]) => a.localeCompare(b))) {
    parts.push(`${k}=${fmtVal(v)}`);
  }
  if (group.method) parts.push(`测法=${group.method}`);
  return {
    description: `缺：${parts.join(' · ')}`,
    group: {
      version: targetVer,
      vars: nextVars,
      ...(group.comparison ? { comparison: structuredClone(group.comparison) } : {}),
      ...(group.method ? { method: group.method } : {}),
    },
  };
}

// Check whether a plan with questions supplies a same-cycle executed reference group for EVERY non-reused candidate
// (DESIGN §0.3 第 8 条): partial coverage is rejected with 409 naming the first uncovered group and its missing reference.
export function questionReferenceIssue(
  d: Experiment,
  plan: Data,
): { error: string; status: number; missingReference?: Data } | null {
  const questions: CycleQuestion[] = Array.isArray(plan?.questions) ? plan.questions : [];
  if (!questions.length) return null;
  const activeQuestions = questions.filter((q) => !questionKeyBlockReason(d, plan, q.key));
  if (!activeQuestions.length) {
    return { error: '该层级需要同周期有效参照组，当前本轮问题均不可比较', status: 409 };
  }
  const groups: Data[] = Array.isArray(plan?.groups) ? plan.groups : [];
  const executed = groups.filter((g) => !g.reuse);
  const fakeRound: Data = { plan, runs: [] };
  let coveredTargets = 0;

  for (const g of executed) {
    if (g.role === 'baseline') continue;
    const targetQuestions = activeQuestions.filter((q) => {
      const v = groupKeyValue(d, plan, g, q.key);
      return v !== undefined && !sameVal(v, q.reference);
    });
    const isRefForSome = activeQuestions.some((q) => sameVal(groupKeyValue(d, plan, g, q.key), q.reference));
    if (!targetQuestions.length && isRefForSome) continue;

    const covered = targetQuestions.some((q) =>
      executed.some((ref) => {
        if (ref.id === g.id) return false;
        if (!sameVal(groupKeyValue(d, plan, ref, q.key), q.reference)) return false;
        const diff = nonQuestionConditionDiffs(d, fakeRound, g, ref, q.key);
        return !diff.workload && diff.others.length === 0;
      }),
    );
    if (!covered) {
      const q = targetQuestions[0] || activeQuestions[0];
      const missingReference = buildMissingReference(d, fakeRound, g, q);
      return {
        error: `该层级要求每个候选组均有同周期同条件参照组，组 ${g.id} 缺少参照（${missingReference.description}）`,
        status: 409,
        missingReference,
      };
    }
    coveredTargets++;
  }

  if (coveredTargets === 0) {
    return { error: '该层级声明了本轮问题，但缺少可与参照组同周期比较的候选组', status: 409 };
  }
  return null;
}

// When a cycle declares neither questions nor a control group, find groups differing by exactly one label
// for side-by-side absolute display ONLY (never deltas or wins; DESIGN §0.3 第 8 条).
export function buildSideBySide(d: Experiment, round: Data): Data[] {
  const groups: Data[] = round.plan?.groups || [];
  if (groups.length < 2) return [];
  const pairs: Data[] = [];
  const wlKeys = new Set<string>(round.plan?.frozen?.workloadVars ?? d.executor?.workloadVars ?? []);
  const labelMap = (g: Data): Data => {
    const wl = workloadOf(round, g, d);
    return {
      version: g.version || d.objective?.currentVersion,
      ...(wl.dataset ? { dataset: wl.dataset } : {}),
      ...(wl.spec ? { spec: wl.spec } : {}),
      ...(g.method ? { method: g.method } : {}),
      ...comparableVars(d, round.plan, g, false),
      ...(wl.vars || {}),
    };
  };
  const maps = groups.map(labelMap);
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const keys = [...new Set([...Object.keys(maps[i]), ...Object.keys(maps[j])])].sort();
      const diffs = keys.filter((k) => !sameVal(maps[i][k], maps[j][k]));
      if (diffs.length === 1) {
        const axis = diffs[0];
        const isWorkloadAxis = axis === 'dataset' || axis === 'spec' || wlKeys.has(axis);
        pairs.push({
          axis,
          groups: [groups[i].id, groups[j].id],
          values: [maps[i][axis] ?? null, maps[j][axis] ?? null],
          displayOnly: true,
          ...(isWorkloadAxis ? { workloadAxis: true } : {}),
        });
      }
    }
  }
  return pairs;
}

function deltaPasses(main: Data, delta: number): boolean {
  return main.margin !== undefined
    ? (main.dir === 'up' ? delta >= -main.margin : delta <= main.margin)
    : (main.dir === 'up' ? delta > 0 && delta >= (main.minDelta || 0) : delta < 0 && -delta >= (main.minDelta || 0));
}

function expectedEffectiveFingerprint(d: Experiment, targetRound: Data, group: Data): { effective?: string; unreadable?: boolean } {
  const plan = targetRound?.plan || {};
  const ver = versionOf(d, group);
  const execVer = ver ? executionVersion(ver, frozenRevisionFor(targetRound, ver)) : { vars: {}, config: {} };
  const planned = plannedParameters(execVer, group, plan);
  if (typeof planned.effective === 'string') return { effective: planned.effective };
  const resources = resourceKeys(plan);
  const overrides: Data = {
    ...(record(execVer.vars) ? execVer.vars : {}),
    ...(group.vars ?? group.overrides),
    ...(record(plan.workloadVars) ? plan.workloadVars : {}),
    ...plan.cycleVars,
  };
  if (typeof execVer.config === 'string') {
    const cfg = ver ? readVersionConfigSync(d, ver, execVer) : null;
    if (!record(cfg)) return { unreadable: true };
    return { effective: fingerprint(scientific({ ...cfg, ...overrides }, resources)) };
  }
  const base = record(execVer.config) ? execVer.config : {};
  return { effective: fingerprint(scientific({ ...base, ...overrides }, resources)) };
}

// Verify actual execution fingerprints (run.parameters format=3) so runtime config/env/measurement drift
// never slips past static plan declarations (DESIGN §0.3 第 2、8 条).
function measuredConditionIssue(
  d: Experiment,
  round: Data,
  group: Data,
  ref: Data,
  questionKey: string,
): string | null {
  const runsFor = (g: Data): { targetRound: Data; targetGroup: Data; runs: Data[] } => {
    if (isReusedGroup(g)) {
      const srcRound = d.rounds?.find((r: Data) => r.n === g.reuse.cycle);
      const srcGroup = srcRound?.plan?.groups?.find((x: Data) => x.id === g.reuse.group) || g;
      const srcRuns = (srcRound?.runs || []).filter((r: Data) => r.group === g.reuse.group && r.state === 'done' && !r.error);
      return { targetRound: srcRound || round, targetGroup: srcGroup, runs: srcRuns };
    }
    const ownRuns = (round.runs || []).filter((r: Data) => r.group === g.id && r.state === 'done' && !r.error);
    return { targetRound: round, targetGroup: g, runs: ownRuns };
  };

  const gSide = runsFor(group);
  const rSide = runsFor(ref);
  const anyStructured = [...gSide.runs, ...rSide.runs].some((r: Data) => r.parameters?.format === 3);
  if (!anyStructured) return null;

  const inspectSide = (side: { targetRound: Data; targetGroup: Data; runs: Data[] }): { snap?: Data; error?: string } => {
    if (!side.runs.length) return {};
    if (!side.runs.every((r: Data) => r.parameters?.format === 3 && typeof r.parameters.effective === 'string')) {
      return { error: '部分实测运行缺少有效条件指纹，仅保留绝对读数' };
    }
    const first = side.runs[0].parameters;
    for (const r of side.runs) {
      if (
        r.parameters.effective !== first.effective
        || r.parameters.definition !== first.definition
        || r.parameters.measurement !== first.measurement
        || r.parameters.revision !== first.revision
      ) {
        return { error: `组 ${side.targetGroup.id} 不同种子的实测条件不一致，仅保留绝对读数` };
      }
    }
    const expected = expectedEffectiveFingerprint(d, side.targetRound, side.targetGroup);
    if (expected.unreadable) {
      return { error: `无法核实组 ${side.targetGroup.id} 配置文件中的实测非问题条件，仅保留绝对读数` };
    }
    if (expected.effective && first.effective !== expected.effective) {
      return { error: `组 ${side.targetGroup.id} 实测条件偏离计划声明（非问题变量或配置在执行期变化），仅保留绝对读数` };
    }
    return { snap: first };
  };

  const gCheck = inspectSide(gSide);
  if (gCheck.error) return gCheck.error;
  const rCheck = inspectSide(rSide);
  if (rCheck.error) return rCheck.error;

  if (gCheck.snap && rCheck.snap) {
    if (gCheck.snap.measurement && rCheck.snap.measurement && gCheck.snap.measurement !== rCheck.snap.measurement) {
      return '实测测量链路不一致，仅保留绝对读数';
    }
    if (questionKey !== 'version') {
      if (gCheck.snap.revision && rCheck.snap.revision && gCheck.snap.revision !== rCheck.snap.revision) {
        return '实测代码检出不一致，仅保留绝对读数';
      }
      if (gCheck.snap.definition && rCheck.snap.definition && gCheck.snap.definition !== rCheck.snap.definition) {
        return '实测版本定义不一致，仅保留绝对读数';
      }
    }
  }
  return null;
}

export function evaluateQuestions(
  d: Experiment,
  round: Data,
  main: Data,
  groupMeanOf: (g: Data) => number | null,
  groupValidOf: (g: Data) => boolean,
  guardrailsByGroup: Map<string, Data[]>,
): { questions: Data[]; evidence: Data[] } {
  const rawQuestions: CycleQuestion[] = Array.isArray(round.plan?.questions) ? round.plan.questions : [];
  const allGroups: Data[] = round.plan?.groups || [];
  const questions: Data[] = [];
  const evidence: Data[] = [];

  for (const q of rawQuestions) {
    const blockedReason = questionKeyBlockReason(d, round.plan, q.key);
    if (blockedReason) {
      questions.push({
        id: q.id,
        key: q.key,
        reference: q.reference,
        ...(q.label ? { label: q.label } : {}),
        blocked: true,
        reason: blockedReason,
        pairs: [],
      });
      continue;
    }

    const refCandidates = allGroups.filter((g) => sameVal(groupKeyValue(d, round.plan, g, q.key), q.reference));
    const pairs: Data[] = [];

    for (const g of allGroups) {
      const gVal = groupKeyValue(d, round.plan, g, q.key);
      if (gVal === undefined || sameVal(gVal, q.reference)) continue;

      const exactRefs = refCandidates.filter((ref) => {
        if (ref.id === g.id) return false;
        const diff = nonQuestionConditionDiffs(d, round, g, ref, q.key);
        return !diff.workload && diff.others.length === 0;
      });
      // Prefer a same-cycle executed, non-skipped, non-unpaired reference group when multiple replicas exist.
      const matchedRef = exactRefs.find((r) => !isReusedGroup(r) && !groupSkip(round, r.id) && !isAppendedUnpaired(round, r) && groupValidOf(r))
        || exactRefs.find((r) => !isReusedGroup(r) && !groupSkip(round, r.id) && !isAppendedUnpaired(round, r))
        || exactRefs.find((r) => !isReusedGroup(r))
        || exactRefs[0];

      const gMean = groupMeanOf(g);
      const gGuardrails = guardrailsByGroup.get(g.id) || [];
      const gUnpaired = isAppendedUnpaired(round, g);

      if (!matchedRef) {
        // Explain why no reference matched: workload mismatch takes precedence, otherwise list other differing conditions,
        // and always attach the missing reference specification for one-click addition.
        let workloadReason: string | null = null;
        let diffReason: string | null = null;
        if (refCandidates.length) {
          const evaluated = refCandidates.map((ref) => ({ ref, ...nonQuestionConditionDiffs(d, round, g, ref, q.key) }));
          const onlyOtherDiffs = evaluated.filter((x) => !x.workload).sort((a, b) => a.others.length - b.others.length);
          if (onlyOtherDiffs.length) {
            diffReason = `另有${onlyOtherDiffs[0].others.join('；')}`;
          } else {
            workloadReason = evaluated[0].workload;
          }
        }
        const missingReference = buildMissingReference(d, round, g, q);
        const pair: Data = {
          questionId: q.id,
          key: q.key,
          group: g.id,
          version: g.version,
          value: gVal,
          reference: null,
          referenceValue: q.reference,
          mean: gMean,
          referenceMean: null,
          delta: null,
          eligible: false,
          beats: false,
          comparable: false,
          ...(workloadReason ? { workload: workloadReason } : {}),
          ...(diffReason ? { diffReason } : {}),
          missingReference,
          ...(gUnpaired ? { unpaired: true, unpairedNote: '追加，未与已跑组时间配对' } : {}),
          ...(isReusedGroup(g) ? { reusedFrom: g.reuse, crossCycleReference: true } : {}),
        };
        pairs.push(pair);
        evidence.push(pair);
        continue;
      }

      const refMean = groupMeanOf(matchedRef);
      const refUnpaired = isAppendedUnpaired(round, matchedRef);
      const unpaired = gUnpaired || refUnpaired;
      const crossCycleReference = isReusedGroup(g) || isReusedGroup(matchedRef);
      const conditionDrift = measuredConditionIssue(d, round, g, matchedRef, q.key);
      const refValid = !isReusedGroup(matchedRef) && !groupSkip(round, matchedRef.id) && groupValidOf(matchedRef);
      const gValid = !isReusedGroup(g) && !groupSkip(round, g.id) && groupValidOf(g);
      const sameCycleComparable = !conditionDrift && !crossCycleReference && !unpaired && refValid && gValid;
      const delta = !conditionDrift && !unpaired && typeof gMean === 'number' && typeof refMean === 'number' ? gMean - refMean : null;
      const eligible = sameCycleComparable && gGuardrails.every((x: Data) => x.pass);
      const beats = eligible && delta !== null && g.role !== 'baseline' && deltaPasses(main, delta);

      const pair: Data = {
        questionId: q.id,
        key: q.key,
        group: g.id,
        version: g.version,
        value: gVal,
        reference: matchedRef.id,
        referenceVersion: matchedRef.version,
        referenceValue: q.reference,
        mean: gMean,
        referenceMean: refMean,
        delta,
        eligible,
        beats,
        comparable: sameCycleComparable,
        ...(conditionDrift ? { conditionDrift } : {}),
        ...(crossCycleReference ? { crossCycleReference: true } : {}),
        ...(unpaired ? { unpaired: true, unpairedNote: '追加，未与已跑组时间配对' } : {}),
        ...(isReusedGroup(g) ? { reusedFrom: g.reuse } : {}),
        ...(isReusedGroup(matchedRef) ? { referenceReusedFrom: matchedRef.reuse } : {}),
      };
      pairs.push(pair);
      evidence.push(pair);
    }

    questions.push({
      id: q.id,
      key: q.key,
      reference: q.reference,
      ...(q.label ? { label: q.label } : {}),
      blocked: false,
      referenceGroups: refCandidates.map((r) => r.id),
      pairs,
    });
  }

  return { questions, evidence };
}

// Verify that a confirmation cycle preserves the exact elected question (axis + reference value),
// both arms' frozen experiment conditions (including shared non-resource scientific vars, workload, method, measurement),
// and when concluded, matching actual execution fingerprints (DESIGN §0.3 第 8 条).
export function confirmationConditionIssue(
  d: Experiment,
  source: Data | undefined,
  target: Data,
  candidate: Data,
  group: Data | undefined,
  refGroup: Data | undefined,
): string | null {
  const evRef = candidate?.evidence?.questionId && candidate?.evidence?.reference ? candidate.evidence : null;
  if (!evRef) return null;
  if (!source || !group || !refGroup) return '确认周期缺少来源周期、候选组或参照组，不能自动采用';

  const srcQ = source.plan?.questions?.find((q: Data) => q.id === evRef.questionId);
  const curQ = target.plan?.questions?.find((q: Data) => q.id === evRef.questionId);
  if (!srcQ || !curQ) return '确认周期缺少原选中问题定义，不能自动采用';
  if (curQ.key !== srcQ.key || !sameVal(curQ.reference, srcQ.reference)) {
    return `确认周期改变了原选中问题（${curQ.key}=${fmtVal(curQ.reference)} 对 原 ${srcQ.key}=${fmtVal(srcQ.reference)}），不能自动采用`;
  }

  const sourceGroup = source.plan?.groups?.find((g: Data) => g.id === candidate.id);
  const srcRef = source.plan?.groups?.find((g: Data) => g.id === evRef.reference);
  if (!sourceGroup || !srcRef) return '来源周期缺少原候选组或原参照组，不能自动采用';

  const armMatches = (srcArm: Data, curArm: Data): boolean => {
    const srcArmNo = source.plan?.frozen?.arms?.[srcArm.id];
    const curArmNo = target.plan?.frozen?.arms?.[curArm.id];
    if (typeof srcArmNo === 'number' && typeof curArmNo === 'number') {
      return srcArmNo === curArmNo;
    }
    return armIdentity(d, source.plan, srcArm).identity === armIdentity(d, target.plan, curArm).identity;
  };
  if (!armMatches(sourceGroup, group)) {
    return `确认周期候选组 ${group.id} 的实验条件与来源周期不一致，不能自动采用`;
  }
  if (!armMatches(srcRef, refGroup)) {
    return `确认周期参照组 ${refGroup.id} 的实验条件与来源周期不一致，不能自动采用`;
  }

  // If both source and target have completed format=3 runs, verify actual measured fingerprints also match
  // (catching any runtime/config/harness drift not visible from static plans).
  const checkMeasuredPair = (srcArm: Data, curArm: Data, label: string): string | null => {
    const srcDone = (source.runs || []).filter((r: Data) => r.group === srcArm.id && r.state === 'done' && !r.error);
    const curDone = (target.runs || []).filter((r: Data) => r.group === curArm.id && r.state === 'done' && !r.error);
    const srcSnap = srcDone.find((r: Data) => r.parameters?.format === 3)?.parameters;
    const curSnap = curDone.find((r: Data) => r.parameters?.format === 3)?.parameters;
    if (!srcSnap || !curSnap) return null;
    if (
      srcSnap.effective !== curSnap.effective
      || srcSnap.definition !== curSnap.definition
      || srcSnap.measurement !== curSnap.measurement
      || srcSnap.revision !== curSnap.revision
    ) {
      return `确认周期${label} ${curArm.id} 的实测条件指纹与来源周期不一致，不能自动采用`;
    }
    return null;
  };
  return checkMeasuredPair(sourceGroup, group, '候选组') || checkMeasuredPair(srcRef, refGroup, '参照组');
}

// Non-mutating dual-track projection for historical cycles (DESIGN §0.7 第 6 条):
// preserves original stored report.compare intact while annotating past cross-condition/cross-workload
// "wins" as「按新规则不可比」, never rolling back prior promotions.
export function historicalNewRuleAssessment(d: Experiment, round: Data): Data | null {
  const stored = round?.report?.compare;
  if (!stored || !Array.isArray(stored.groups)) return null;
  const groups: Data[] = round.plan?.groups || [];
  const ref = stored.against ? groups.find((g) => g.id === stored.against) : groups.find((g) => g.control);
  const items: Data[] = [];
  let hasIncomparableWin = false;

  for (const entry of stored.groups) {
    const g = groups.find((x) => x.id === entry.group);
    if (!g || (ref && g.id === ref.id)) continue;
    let reason: string | null = null;
    if (ref) {
      reason = workloadMismatch(round, g, ref, d);
      if (!reason) {
        const gMethod = g.method ?? null, rMethod = ref.method ?? null;
        if (gMethod !== rMethod) reason = `测法不同（${gMethod || '默认'} 对 ${rMethod || '默认'}）`;
      }
    }
    const historicallyWon = !!entry.beatsControl;
    const historicallyCompared = entry.delta !== null && entry.delta !== undefined;
    if (reason && (historicallyWon || historicallyCompared)) {
      if (historicallyWon) hasIncomparableWin = true;
      items.push({
        group: entry.group,
        reference: ref?.id || null,
        historicalBeatsControl: historicallyWon,
        historicalDelta: entry.delta ?? null,
        comparable: false,
        label: '按新规则不可比',
        reason,
      });
    }
  }

  if (!items.length) return null;
  const summary = items.map((it) => {
    const deltaPart = typeof it.historicalDelta === 'number'
      ? `（Δ=${it.historicalDelta >= 0 ? '+' : ''}${it.historicalDelta}）`
      : '';
    return `${it.group}${it.reference ? ` 对 ${it.reference}` : ''}：${it.historicalBeatsControl ? '历史记录为胜出' : '历史记录有差值'}${deltaPart}，${it.label}（${it.reason}）`;
  }).join('；');
  return {
    cycle: round.n,
    label: '按新规则不可比',
    hasIncomparableWin,
    summary,
    items,
  };
}
