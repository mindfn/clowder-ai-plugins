import { roundMetricVersion } from './compare.js';
import { groupSkip } from './groups.js';
import { definitionOf, fingerprint, measurementOf, plannedParameters, resourceKeys, scientific, usableEnvText } from './parameters.js';
import { slotPolicy } from './slots.js';
import { record } from './store.js';
import { tierOf } from './tiers.js';
import { executionVersion, readVersionConfigSync, versionRevisionSync } from './versions.js';
import { declaredWorkload, workloadChange, workloadOf } from './workload.js';
import type { Data, Experiment } from './types.js';

// An objective's experiments 1…N (DESIGN §0.3): d.arms[] = { no, name, identity, conditions, labels, notes, created, seen }.
// A group is its cycle and id inside a cycle; across cycles it is its experiment number. Renaming or notes never
// touch the identity, so they never change the number.

// The measurement registered in Step 3: what the executor runs and how its output is read.
export const registeredMeasurement = (d: Experiment): string => fingerprint({ commands: d.executor?.commands ?? null,
  resultMap: d.executor?.resultMap ?? [], failureField: d.executor?.failureField ?? null });

// What a person reads: the version, the test set and the variables the executor reads, without resources.
const labelsOf = (plan: Data, group: Data, workload: Data): Data => ({
  ...scientific({ ...(group.vars ?? group.overrides), ...(record(plan.workloadVars) ? plan.workloadVars : {}), ...plan.cycleVars }, resourceKeys(plan)), version: group.version,
  ...(workload.dataset ? { dataset: workload.dataset } : {}), ...(workload.spec ? { spec: workload.spec } : {}) });

// A group seen again under its identity keeps its number; a new identity takes the next one.
function place(arms: Data[], identity: string, entry: Data, cycle: number, group: string): number {
  let arm = arms.find(a => a.identity === identity);
  if (!arm) arms.push(arm = { no: Math.max(0, ...arms.map(a => a.no)) + 1, identity, ...entry, notes: {}, seen: [] });
  if (!arm.seen.some((s: Data) => s.cycle === cycle && s.group === group)) arm.seen.push({ cycle, group });
  return arm.no;
}

// A group of a cycle run before arms existed joins others only on one complete recorded fingerprint.
// Its measurement is what actually ran, never the registration, so it never merges with a newer group.
function legacyConditions(round: Data, group: Data): Data | null {
  const done = (round.runs || []).filter((run: Data) => run.group === group.id && run.state === 'done'), first = done[0]?.parameters;
  if (!done.length || !done.every((run: Data) => run.parameters?.format === 3
    && ['definition', 'effective', 'measurement'].every(key => typeof run.parameters[key] === 'string' && run.parameters[key] === first[key]))) return null;
  return { legacy: true, definition: first.definition, effective: first.effective, workload: workloadOf(round, group), measurement: first.measurement };
}

// The first time arms are written, the cycles before them are numbered once, by cycle and plan order.
// Their plans are only read.
export function ensureArms(d: Experiment): Data[] {
  if (Array.isArray(d.arms)) return d.arms;
  const arms: Data[] = d.arms = [];
  for (const round of d.rounds.filter((r: Data) => r.state !== 'planned' && Array.isArray(r.plan?.groups)).sort((a: Data, b: Data) => a.n - b.n))
    for (const group of round.plan.groups) {
      const conditions = legacyConditions(round, group);
      place(arms, conditions ? fingerprint(conditions) : `legacy:${round.n}:${group.id}`, { name: group.label,
        conditions: conditions ?? { legacy: true, cycle: round.n, group: group.id }, labels: labelsOf(round.plan, group, workloadOf(round, group)),
        created: { cycle: round.n, at: round.start ?? null, by: 'system' } }, round.n, group.id);
    }
  return arms;
}

// What makes a group the experiment it is: the version's own commit and config (an execution revision does not
// change it), the declared effective conditions without resources, the workload, the measurement and its label.
// A frozen plan answers with its snapshot, so a group added to a running cycle is judged as the cycle started.
export function armIdentity(d: Experiment, plan: Data, group: Data): { identity: string; conditions: Data } {
  const planned = plannedParameters(d.versions.find((v: Data) => v.id === (group.version || d.objective.currentVersion)), group, plan);
  const workload = declaredWorkload(d, plan, group);
  const conditions = { definition: planned.definition, effective: planned.effective ?? planned.overrides, workload,
    measurement: plan.frozen?.measurement ?? registeredMeasurement(d), method: group.method ?? null };
  return { identity: fingerprint(conditions), conditions };
}

// Frozen when a cycle starts (successor plans drop it, like slotPolicy): the registration snapshot, and for each
// given group its workload (version defaults included) and experiment number. Other groups' entries stay as they are.
export function freezeGroups(d: Experiment, plan: Data, groups: Data[], meta: { cycle: number; at: number; by: string }): Data {
  const frozen: Data = plan.frozen ??= { arms: {}, workloads: {}, workloadVars: [...(d.executor?.workloadVars || [])],
    measurement: registeredMeasurement(d), method: d.executor?.method ?? null };
  const arms = ensureArms(d);
  for (const group of groups) {
    const { identity, conditions } = armIdentity(d, plan, group);
    const version = d.versions.find((v: Data) => v.id === (group.version || d.objective.currentVersion));
    const declaredVars = scientific({ ...(record(version?.vars) ? version.vars : {}), ...(group.vars ?? group.overrides), ...(record(plan.workloadVars) ? plan.workloadVars : {}), ...plan.cycleVars }, resourceKeys(plan));
    frozen.workloads[group.id] = structuredClone(conditions.workload);
    frozen.arms[group.id] = place(arms, identity, { name: group.label, conditions, labels: labelsOf(plan, group, conditions.workload), declaredVars,
      created: { cycle: meta.cycle, at: meta.at, by: meta.by } }, meta.cycle, group.id);
  }
  return frozen;
}

export function armOf(d: Experiment, cycle: number, group: string): number | null {
  return d.rounds.find((r: Data) => r.n === cycle)?.plan?.frozen?.arms?.[group]
    ?? d.arms?.find((arm: Data) => arm.seen?.some((s: Data) => s.cycle === cycle && s.group === group))?.no ?? null;
}

const ENVIRONMENT = { machine: '机器', chip: '芯片', driver: '驱动', python: 'Python', data: '数据版本' } as const;
const reported = (value: unknown) => value === undefined ? '未报' : typeof value === 'string' ? value : JSON.stringify(value);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const hasHardwareEvidence = (env: unknown): env is Data => record(env) && usableEnvText(env.machine) && usableEnvText(env.chip);
const testedVersionId = (plan: Data): string | undefined => {
  const groups: Data[] = plan.groups || [];
  const control = groups.find((g: Data) => g.control);
  return (groups.find((g: Data) => !g.control && g.role !== 'baseline' && g.version && g.version !== control?.version) || control || groups[0])?.version;
};

export function frozenRevisionFor(targetRound: Data | undefined, ver: Data): number {
  if (!targetRound) return ver.revisions?.at(-1)?.rev ?? 0;
  if (record(targetRound.frozenExecutionRevisions) && Object.hasOwn(targetRound.frozenExecutionRevisions, ver.id)) {
    return Number(targetRound.frozenExecutionRevisions[ver.id]) || 0;
  }
  if (record(targetRound.executionRevisions) && Object.hasOwn(targetRound.executionRevisions, ver.id)) {
    return Number(targetRound.executionRevisions[ver.id]) || 0;
  }
  const existingGroupVersions = new Set<string>((targetRound.plan?.groups || []).map((g: Data) => g.version).filter(Boolean));
  const existedAtStart = existingGroupVersions.has(ver.id)
    || (typeof ver.at === 'number' && typeof targetRound.start === 'number' && ver.at <= targetRound.start);
  return existedAtStart ? 0 : (ver.revisions?.at(-1)?.rev ?? 0);
}

// Whether a recorded reading of a group may stand for a target group without measuring again (DESIGN §0.3 第 7 条):
// the first condition that does not hold, in words, or null. A target plan not yet started is checked as it would start.
export function reuseIssue(d: Experiment, source: { cycle: number; group: string }, target: { plan: Data; group: Data | string; round?: Data }): string | null {
  const round = d.rounds.find((r: Data) => r.n === source.cycle);
  if (!round) return `第 ${source.cycle} 周期不存在`;
  const group = round.plan?.groups?.find((g: Data) => g.id === source.group);
  if (!group) return `第 ${round.n} 周期没有组 ${source.group}`;
  const wanted = typeof target.group === 'string' ? target.plan?.groups?.find((g: Data) => g.id === target.group) : target.group;
  if (!wanted) return '目标计划里没有这一组';
  const runs: Data[] = (round.runs || []).filter((run: Data) => run.group === group.id), seeds: number[] = round.plan.seeds || [];
  if (groupSkip(round, group.id) || !seeds.length || runs.some(run => run.state !== 'done' || run.error || run.evidence === false)
    || !seeds.every(seed => runs.some(run => run.seed === seed))) return '读数不完整：有种子没跑完、被跳过或出错，只能重跑';
  if (runs.some(run => run.parameters?.format !== 3 || typeof run.parameters.effective !== 'string'
    || typeof run.parameters.measurement !== 'string' || run.parameters.revision === undefined)) return '旧读数缺执行指纹，只能重跑';
  const first = runs[0].parameters;
  if (runs.some(run => run.parameters.revision !== first.revision)) return '旧读数的代码检出前后不一致，只能重跑';
  if (runs.some(run => run.parameters.measurement !== first.measurement)) return '旧读数的测法或测量工具链前后不一致，只能重跑';
  if (runs.some(run => run.parameters.effective !== first.effective || run.parameters.definition !== first.definition
    || run.parameters.resources !== first.resources)) {
    return '旧读数的有效条件前后不一致，只能重跑';
  }
  const plan: Data = { ...target.plan, tierRule: target.plan.tierRule ?? tierOf(d, target.plan), slotPolicy: target.plan.slotPolicy ?? slotPolicy(d, target.plan) };
  const from = d.versions.find((v: Data) => v.id === group.version), to = d.versions.find((v: Data) => v.id === (wanted.version || d.objective.currentVersion));
  if (!from || !to || definitionOf(from) !== definitionOf(to)) return '代码与配置不同（版本提交或配置）';
  const targetExecRev = frozenRevisionFor(target.round, to);
  const execTo = executionVersion(to, targetExecRev);
  const expected = plannedParameters(execTo, wanted, plan);
  if (to.id === group.version && (round.executionRevisions?.[to.id] ?? 0) !== targetExecRev
    || runs.some(run => run.parameters.definition !== expected.definition)) return '执行修订不同';
  const hasProject = typeof d.objective?.projectPath === 'string' && d.objective.projectPath.length > 0;
  const targetRev = hasProject ? versionRevisionSync(d, to, execTo) : null;
  if (typeof first.revision === 'string' && first.revision && targetRev && (!targetRev.known || targetRev.revision !== first.revision)) {
    return '代码检出不同（目标工作区或修订已变化），只能重跑';
  }
  if (runs.some(run => run.parameters.resources !== expected.resources)) return '有效条件不同（变量或本轮参数）';
  if (expected.effective !== undefined) {
    if (runs.some(run => run.parameters.effective !== expected.effective)) return '有效条件不同（变量或本轮参数）';
  } else {
    const baseConfig = readVersionConfigSync(d, to, execTo);
    if (!baseConfig) return '有效条件无法核对（配置文件不可读或未检出，只能重跑）';
    const resources = resourceKeys(plan);
    const overrides = { ...execTo.vars, ...wanted.vars, ...(record(plan.workloadVars) ? plan.workloadVars : {}), ...plan.cycleVars };
    const targetEffective = fingerprint(scientific({ ...baseConfig, ...overrides }, resources));
    if (runs.some(run => run.parameters.effective !== targetEffective)) {
      return '有效条件不同（配置文件或变量已变更）';
    }
  }
  const workload = workloadChange(round, group, { plan }, wanted, d);
  if (workload) return workload;
  if (typeof round.plan.frozen?.measurement !== 'string') return '旧周期没有登记测法快照，只能重跑';
  if (round.plan.frozen.measurement !== (target.plan.frozen?.measurement ?? registeredMeasurement(d)) || (group.method ?? null) !== (wanted.method ?? null)) return '测法不同';
  const usesHarness = Object.values(d.executor?.commands || {}).some((command) => typeof command === 'string' && command.includes('{harness}'));
  if (usesHarness || hasProject) {
    let targetHarness: { known: boolean; revision: string | null } = { known: true, revision: null };
    if (usesHarness) {
      const harnessId = target.round?.version || testedVersionId(plan);
      const harnessBase = d.versions.find((v: Data) => v.id === harnessId) || to;
      const harnessExec = executionVersion(harnessBase, frozenRevisionFor(target.round, harnessBase));
      targetHarness = harnessExec.commit ? versionRevisionSync(d, harnessBase, harnessExec) : versionRevisionSync(d, to, execTo);
    }
    if (usesHarness && (!targetHarness.known || !targetHarness.revision)) return '测法不同（无法核对测量工具链修订，只能重跑）';
    if (first.measurement !== measurementOf(d.executor || {}, targetHarness.revision)) return '测法不同（测量工具链或执行器配置已变化）';
  }
  if (round.plan.slotPolicy?.formal === 'parallel' && round.plan.slotPolicy.aa !== true) {
    return '旧读数在并发运行时尚未通过有效的 A/A 校准，只能重跑';
  }
  // The plugin's own env.hardware describes its host, not a remote executor: only usable executor-reported machine & chip count.
  if (runs.some(run => run.env?.reported !== true || !hasHardwareEvidence(run.env))) return '旧读数没有执行器上报的运行环境，只能重跑';
  const keys = Object.keys(ENVIRONMENT) as (keyof typeof ENVIRONMENT)[], measured = runs[0].env;
  const unsteady = keys.filter(key => runs.some(run => !same(run.env[key], measured[key])));
  if (unsteady.length) return `旧读数的运行环境前后不一致（${unsteady.map(key => ENVIRONMENT[key]).join('、')}），只能重跑`;
  const environment = d.executor?.environment;
  if (!hasHardwareEvidence(environment)) return '目标侧没有可用环境快照，只能重跑';
  const differs = keys.filter(key => !same(measured[key], environment[key]));
  if (differs.length) return `运行环境不同（${differs.map(key => `${ENVIRONMENT[key]}：${reported(measured[key])} 对 ${reported(environment[key])}`).join('；')}）`;
  const machine = round.plan.slotPolicy?.machine, here = plan.slotPolicy?.machine;
  if (machine && here && machine !== here) return `资源池机器标签不同：${machine} 对 ${here}`;
  const metrics = roundMetricVersion(d, round), current = String(d.metrics?.version || 'E1');
  if (metrics !== current) return `指标定义版本不同：${metrics} 对 ${current}`;
  // An unknown checkout (e.g. non-Git directory where revision is null) cannot prove code stayed unchanged.
  if (typeof first.revision !== 'string' || !first.revision) return '旧读数缺少代码检出指纹，无法确认代码未变，只能重跑';
  if (targetRev && (!targetRev.known || targetRev.revision !== first.revision)) return '代码检出不同（目标工作区或修订已变化），只能重跑';
  return null;
}
