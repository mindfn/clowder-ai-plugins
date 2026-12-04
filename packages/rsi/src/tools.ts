import { quickSummary } from './quick.js';
import { validateSlots } from './slots.js';
import { controlSkipped, groupSkip, stripAppendedGroups } from './groups.js';
import { championVsBaseline } from './baseline.js';
import { experimentConclusion, hypothesisBatchIssue, hypothesisFields, hypothesisRefreshState, hypothesisViews, importHypotheses, planAssociations } from './hypotheses.js';
import { tierOf, tiersOf, validateTiers } from './tiers.js';
import { progressView } from './progress.js';
import { RSI_CP_INIT, createFixtures } from './fixtures.js';
import { act } from './actions.js';
import { clipTitle, submitInitStep, enqueue, kick, mention, message, prepSettled, stepMemberOf, STOP_TARGET, syncObjective } from './init.js';
import { abandonRepair, buildCloseoutReport, conclude, comparison, controlGroup, cycleGroupReadouts, cycleLibrary, explicitSeedIssue, freshSeeds, notifyAwaitingCycleVars, propose, resolveRsiParent, RUN_ORDERS, type RunOrder, validOrder, validateReservedSeeds, validPlan } from './cycles.js';
import { roundMetrics, sliceMatrix, validateSliceSpecs } from './compare.js';
import { currentDeliveryJudgment, deliveryCriterionIssue } from './delivery.js';
import { parseScheduleText } from './schedule.js';
import { record, text } from './store.js';
import type { Data, Experiment, PrepItem, RsiState, Section, ToolContext } from './types.js';
import { cycleDataNodes, parseDataBlocks } from './structured-data.js';
import { platform } from 'node:os';
import { executionVersion } from './versions.js';
import { exploration, explorationBrief } from './explorations.js';

const fields = ['preflight', 'submit', 'get', 'cancel', 'collect', 'analyze'];
export function executorInput(input: Data): boolean {
  return ['preflight', 'submit', 'collect'].every((k) => text(input[k]))
    && fields.every((k) => input[k] === undefined || text(input[k]))
    && (input.failureField === undefined || text(input.failureField))
    && (input.timeout === undefined || Number.isSafeInteger(+input.timeout) && +input.timeout > 0)
    && (input.poll === undefined || Number.isSafeInteger(+input.poll) && +input.poll > 0)
    && (input.resultMap === undefined || Array.isArray(input.resultMap) && input.resultMap.every((m: unknown) => record(m) && text(m.metric) && text(m.field)))
    && (input.workloadVars === undefined || Array.isArray(input.workloadVars) && input.workloadVars.every(text))
    && (input.method === undefined || text(input.method) && input.method.trim().length <= 240);
}

function registerExecutor(state: RsiState, d: Experiment, input: Data) {
  const commands = Object.fromEntries(fields.filter((k) => input[k] !== undefined).map((k) => [k, input[k]]));
  d.executor = { mcp: 'rsi.executor', state: 'probing', commands, failureField: input.failureField, resultMap: input.resultMap || [], ...(input.timeout !== undefined ? { timeout: +input.timeout } : {}), ...(input.poll !== undefined ? { poll: +input.poll } : {}),
    // The variables that decide the workload and the measurement in words (DESIGN §0.3 第 2 条); cycles freeze both at their start.
    ...(input.workloadVars?.length ? { workloadVars: [...new Set<string>(input.workloadVars)] } : {}), ...(input.method !== undefined ? { method: input.method.trim() } : {}),
    ops: Object.entries(commands).map(([op, command]) => ({ op, tool: command })), pending: d.executor.pending?.executionId === d.exec!.run!.id ? d.executor.pending : undefined };
  enqueue(state, d, 'executor', { action: 'preflight', executionId: d.exec!.run!.id });
}

function currentStep(d: Experiment, input: Data) {
  const raw = input.step;
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && /^[1-7]$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  const plan = Number.isInteger(num) ? d.plan[num - 1] : d.plan.find((p) => p.k === raw);
  return plan?.k;
}

function normalizeFacts(raw: unknown): { k: string; v: string }[] | undefined | null {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    const out: { k: string; v: string }[] = [];
    for (const f of raw) {
      if (typeof f === 'string') {
        const s = f.trim();
        if (!s) return null;
        const m = /^([^:：]{1,40})[:：]\s*(.+)$/.exec(s);
        out.push(m ? { k: m[1].trim(), v: m[2].trim() } : { k: '依据', v: s });
      } else if (record(f) && text(f.k) && typeof f.v === 'string') {
        out.push({ k: f.k, v: f.v });
      } else {
        return null;
      }
    }
    return out;
  }
  if (record(raw)) {
    const entries = Object.entries(raw);
    if (entries.some(([k, v]) => !k.trim() || typeof v !== 'string')) return null;
    return entries.map(([k, v]) => ({ k: k.trim(), v: v as string }));
  }
  return null;
}

function claimed(d: Experiment, section: Section, ctx: ToolContext) {
  const ex = d.exec?.[section], plan = d.plan.find((p) => p.k === section)!;
  return ex?.state === 'started' && ex.by === ctx.catId && ex.invocationId === ctx.invocationId
    && plan.deps.every((k) => d.steps?.[k] && !d.steps[k]!.stale && d.steps[k]!.rev === ex.base[k]);
}

function task(state: RsiState, d: Experiment, ctx: ToolContext, input: Data = {}) {
  let targetCycle: number | undefined;
  if (input.cycle !== undefined) {
    const n = Number(input.cycle);
    if (!Number.isInteger(n) || n < 1) return { error: 'cycle must be a positive integer', status: 400 };
    targetCycle = n;
  }
  const template = createFixtures().templates['cp-converge'];
  const steps = d.plan.filter((p) => d.exec?.[p.k]?.state === 'started' && d.exec[p.k]!.by === ctx.catId).map((p) => {
    const ex = d.exec![p.k]!;
    ex.invocationId = ctx.invocationId;
    const prototype = RSI_CP_INIT.find((s) => s.section === p.k)!;
    return { step: d.plan.indexOf(p) + 1, section: p.k, executionId: ex.id, ask: prototype.ask,
      ...(p.k === 'goal' && d.objective.brief ? { brief: d.objective.brief, briefInstruction: '为相关立项信息新增带 id、title、value 的可确认条目，列清需要主人核对的条件。确认条目为立项口径。' } : {}),
      items: d.prep.filter((item) => item.section === p.k).map((item) => ({ id: item.id, title: item.title, meaning: item.title,
        value: item.value, userOwned: !!item.mine, format: 'value: string; facts?: string[]（如 ["依据：README"]，兼容 [{k,v}]）; can?: string; rec?: explore|fixed|excluded; tag?: string；已有条目也可用顶层 2 层 values: { "<id>": "<值>" } 简写',
        example: template.prep.find((p) => p.id === item.id)?.value || '填写项目中的观察、依据和建议。' })),
      ...(d.objective.projectPath && p.k !== 'goal' ? { itemsAreYours: '这一步的条目由你按这个项目来定：每条自己起 id（小写、短横线）和 title，按项目实际增删；重做时没再提交的条目会被去掉。下面 examples 是另一个项目（CartPole 强化学习）的写法，只看结构，不要照抄名字。',
        examples: template.prep.filter((x) => x.section === p.k).map((x) => ({ id: x.id, title: x.title, value: x.value })) } : {}),
      ...(['goal', 'design'].includes(p.k) ? { hypothesisIntake: '可随本步提交 hypotheses: [{ key, title, summary, category?, method?, source?, rejectionReason?, refs? }]，整理已有起点与未验证方向。key 是短小稳定的来源标识；已有同源条目可补引用。' } : {}),
      deps: p.deps.map((k) => ({ step: d.plan.findIndex((p) => p.k === k) + 1, section: k, version: d.steps![k]!.rev, items: d.prep.filter((item) => item.section === k) })),
      ...(p.k === 'run' ? { window: '支持「不限制」「周一至周五 09:00–18:00；周六至周日 全天」「2026-11-21~2026-11-30 09:00–18:00」或「20:00–08:00」', executor: '先用原生 MCP 工具 rsi_executor 登记 preflight/submit/collect 命令（可用占位符 {config}/{run}/{seed}/{job}/{harness}/{version}/{commit}；{harness} 仅用于定位本周期目标版本或最新提交版本的测量脚本，被测代码必须从当前工作目录 cwd 或按 {version}/{commit} 取，严禁脚本按自身路径如 $(dirname "$0")/.. 去部署被测包，避免对照组静默跑成新版本代码；同步前台 submit 省略 get，异步长任务请配 get 与 cancel，analyze 仅用于失败诊断）；异步 get 对已结束或未知/已清理作业应输出终态 JSON（如 {"state":"done","exitCode":0} 或 {"state":"cancelled"}），cancel 对已停止作业应幂等退出 0；preflight 通过且本步 items 已通过 rsi_submit 提交后才完成。' } : {}),
      ...(p.k === 'rules' ? { metrics: { version: 'E1', items: [{ id: 'score', name: '得分', how: 'metrics.json 的 score', dir: 'up', unit: '分', locked: true, guard: false }], slices: '可选分档量尺数组：[{ id, name, axis, axisUnit?, stats: [{ id, name, unit?, dir: up|down, threshold?, primary? }] }]；collect 对应输出 slices: { "<id>": [{ at, values: { "<stat>": number }, pass? }] }' } } : {}),
      ...(p.k === 'design' ? { specification: d.policy.tiers ? { tiers: d.policy.tiers, scenarios: d.policy.scenarios || [] } : null, hypothesisIds: (d.hypotheses || []).filter((h: Data) => !h.archived).map((h: Data) => ({ id: h.id, title: h.title })),
        baselineInstruction: '长期基线组可标 role: baseline；它独立于本轮 control。为总览对齐，填 upcoming.comparison: {dataset, spec}；同轮不同规格可在组内覆盖 comparison。' } : {}),
      ...(p.k === 'design' ? { slotsInstruction: d.policy.slots ? `当前资源池：${d.policy.slots.key} ← ${d.policy.slots.pool.join(', ')}。组可写 slots 表示占用的资源数（默认 1），插件把分到的资源写入运行 config 的 ${d.policy.slots.key}。` : '一台机器有多张卡时，可选 specification.slots = {key, pool, formal?, machine?} 声明资源池：快测并发，正式运行在 A/A 通过前逐个运行。' } : {}),
      ...(p.k === 'design' ? { quickInstruction: '在 Step 5 声明实验组和对应对照，并用 upcoming.quick = {vars,timeoutSec} 声明小规模快测（建议每组 60–120 秒，系统允许 30–900 秒）。同一执行器应读取快测覆盖参数；快测只取首个种子，结果不参与证据，失败组不会进入正式运行。' } : {}),
      ...(p.k === 'design' || p.k === 'baseline' ? { upcoming: { groups: [{ id: 'control', label: '对照', vars: {}, control: true }, { id: 'change', label: '一个改动', vars: { '<配置里的键>': '<新取值>' } }], seeds: [11, 23] } } : {}) };
  });
  const isEvaluator = d.members.find((m) => m.role === 'evaluate')?.catId === ctx.catId;
  const evalPending = isEvaluator ? d.rounds.filter((r: Data) => r.state === 'evaluating') : [];
  const evaluate = targetCycle !== undefined ? evalPending.find((r: Data) => r.n === targetCycle) : evalPending[0];
  const version = d.members.find((m) => m.role === 'iterate')?.catId === ctx.catId && d.versionRequest;
  const analyzePending = d.rounds.filter((r: Data) => r.analysis?.waiting.includes(ctx.catId));
  const analyze = targetCycle !== undefined ? analyzePending.find((r: Data) => r.n === targetCycle) : analyzePending[0];
  const refresh = d.hypothesisRefresh?.state === 'pending' && d.hypothesisRefresh.member === ctx.catId ? d.hypothesisRefresh : null;
  if (!steps.length && !evaluate && !version && !analyze && !refresh) {
    const latest = targetCycle !== undefined
      ? d.rounds.find((r: Data) => r.n === targetCycle)
      : [...d.rounds].reverse().find((r: Data) => r.state !== 'planned');
    if (latest?.analysis?.missing?.includes(ctx.catId)) {
      return { error: `第 ${latest.n} 周期的方向讨论已超时收口（结论卡片已发出），本轮无需再提交方向。`, status: 409 };
    }
    return { error: 'It is not this member’s turn', status: 403 };
  }
  if (evaluate) evaluate.invocationId = ctx.invocationId;
  if (analyze) (analyze.analysis.turns ||= {})[ctx.catId] = ctx.invocationId;
  if (version) version.invocationId = ctx.invocationId;
  if (refresh) refresh.invocationId = ctx.invocationId;
  const requestedRound = version && d.rounds.find((r: Data) => r.n === version.cycle);
  const requestedBase = version && d.versions.find((v: Data) => v.id === resolveRsiParent(d, requestedRound || undefined, undefined, version.direct));
  const executableBase = requestedBase && executionVersion(requestedBase);
  const evalSlices = evaluate ? sliceMatrix(d, evaluate) : [];
  const analyzeSlices = analyze ? (Array.isArray(analyze.report?.slices) && analyze.report.slices.length ? analyze.report.slices : sliceMatrix(d, analyze)) : [];
  return { hypotheses: hypothesisViews(d), specification: { tiers: tiersOf(d), scenarios: d.policy.scenarios || [] }, objective: d.objective, progress: progressView(d, Date.now()), projectPath: d.objective.projectPath, steps, versions: d.versions,
    // The shell that runs the registered commands, so members write commands that run on this host.
    shell: platform() === 'win32' ? 'cmd' : 'sh', stepVersions: d.steps,
    ...(refresh ? { hypothesisRefresh: {
      id: refresh.id, existing: (d.hypotheses || []).map((h: Data) => ({ id: h.id, key: h.importKey, title: h.title, source: h.source })),
      library: (state.library[d.objective.projectId] || []).filter(doc => doc.objectives?.includes(d.objective.id)).slice(-20)
        .map(doc => ({ id: doc.id, cycle: doc.cycle, title: doc.title, url: doc.url, path: doc.path, excerpt: doc.body?.slice(0, 1200) })),
      conclusions: d.rounds.filter((r: Data) => r.report).slice(-8).map((r: Data) => ({ ...experimentConclusion(r),
        groups: (r.plan?.groups || []).map((g: Data) => ({ id: g.id, label: g.label, version: g.version, ...(groupSkip(r, g.id) ? { skipped: groupSkip(r, g.id) } : {}) })) })),
      next: '用 rsi_submit({step:"hypotheses",refreshId,hypotheses:[{key,title,summary,category?,method?,source?,rejectionReason?,refs?}]}) 提交。沿用已有 key，复用真实周期/组引用；没有新增或补充时提交 []。',
    } } : {}), ...(evaluate ? { evaluate: { cycle: evaluate.n, aborted: evaluate.aborted || null, ...(evaluate.skipped ? { skipped: evaluate.skipped } : {}), ...(evalPending.length > 1 ? { pendingCycles: evalPending.map((r: Data) => r.n) } : {}), plan: evaluate.plan, runs: evaluate.runs, metrics: roundMetrics(d, evaluate), comparison: comparison(d, evaluate), readouts: cycleGroupReadouts(d, evaluate), ...(evalSlices.length ? { slices: evalSlices } : {}), library: cycleLibrary(state, d), next: (controlSkipped(evaluate) ? '对照组已跳过，仅评估绝对读数；本周期不能比较、采用或晋升。' : '') + '调用原生 MCP 工具 rsi_conclude 提交 verdict/findings/options；方向 cites 引用之前周期的资料库条目。' } } : {}),
    ...(analyze ? { analyze: { cycle: analyze.n, ...(analyzePending.length > 1 ? { pendingCycles: analyzePending.map((r: Data) => r.n) } : {}), report: { verdict: analyze.report.verdict, findings: analyze.report.summary, confirmation: analyze.confirmation }, plan: analyze.plan, runs: analyze.runs,
      metrics: roundMetrics(d, analyze), comparison: comparison(d, analyze), ...(analyzeSlices.length ? { slices: analyzeSlices } : {}), library: cycleLibrary(state, d),
      next: '调用原生 MCP 工具 rsi_propose({cycle,options:[{k,title,why,kind?,target?,cites?}]}) 交你的方向。target 写这个方向要改的对象（例如 lr、group_size、train.py 的奖励），几个分析成员的第一方向种类和对象都相同就算意见一致。' } } : {}),
    ...(version ? { version: { ...version, ...(executableBase ? { executionBase: { version: executableBase.id, commit: executableBase.commit, revision: executableBase.executionRev } } : {}), next: version.standalone
      ? '这是独立候选登记。调用 rsi_version({change,commit,config}) 绑定提交，随后用第 5 步另行提交计划。无法登记时传 cannot。'
      : version.repair ? '修好阻塞并提交 git，调用 rsi_version({change,commit,config})；执行修复登记在目标版本的执行修订中，准备期业务代码修复登记正式新版本。修不了就提交 cannot。' : '按方向修改项目并提交 git；调用原生 MCP 工具 rsi_version({change,commit,config})。config 是 JSON 对象或项目内 JSON 文件路径（也可用 configPath）。若所选方向契约冲突或无法满足，可调 rsi_version({cannot:"原因"}) 退回重新选方向。' } } : {}) };
}

// Some member runtimes hand nested arguments over as JSON text ("items": "[{…}]"); read them as the structures they describe.
// Text that is not JSON (a shell command such as "[ -f train.py ]") stays as it is.
function stampGovernance(round: Data, d: Experiment, catId: string, changes: Data | null) {
  if (changes) round.govChanges = structuredClone(changes);
  const member = d.members.find(m => m.role === 'iterate');
  round.stageMembers ||= {};
  round.stageMembers.gov = { catId, name: member?.name || catId };
}

const structured = (v: unknown) => { if (typeof v !== 'string' || !/^\s*[[{]/.test(v)) return v; try { return JSON.parse(v); } catch { return v; } };
const memberOf = (d: Experiment, catId: string) => d.members.some((m) => m.catId === catId)
  || Object.values<Data>(d.stepMembers || {}).some((m) => m?.catId === catId);

export function toolAction(state: RsiState, method: string, raw: Data, ctx: ToolContext, now: number): Data {
  const input: Data = Object.fromEntries(Object.entries(raw || {}).map(([k, v]) => [k, structured(v)]));
  const d = Object.values(state.experiments).find((d) => d.objective.thread === ctx.threadId);
  if (!d?.objective.projectPath) return { error: 'No real RSI objective in this thread', status: 404 };
  if (!memberOf(d, ctx.catId)) {
    if (method === 'rsi.propose') {
      const cycle = Number(input.cycle), round = d.rounds.find((r: Data) => r.n === cycle);
      if (round?.analysis?.turns?.[ctx.catId] === ctx.invocationId) {
        return { error: `Proposal window for cycle ${cycle} closed because this member was removed from discussion; proposal not recorded`, status: 409 };
      }
    }
    return { error: 'Not an objective member', status: 403 };
  }
  if (method === 'rsi.task') {
    for (const plan of d.plan) {
      const execution = d.exec?.[plan.k];
      if (execution?.state !== 'started' || execution.by !== ctx.catId) continue;
      if (plan.deps.some((k) => d.steps?.[k]?.rev !== execution.base[k] || d.steps?.[k]?.stale)) {
        delete d.exec![plan.k];
        if (d.steps?.[plan.k]) Object.assign(d.steps[plan.k]!, { stale: true, redo: true });
        kick(state, d.objective.id, now);
        return task(state, state.experiments[d.objective.id], ctx, input);
      }
    }
    return task(state, d, ctx, input);
  }
  if (method === 'rsi.conclude') {
    // The cycle may arrive as text ("1"); a cycle that does not exist says so instead of asking for rsi.task.
    const cycle = Number(input.cycle), round = d.rounds.find((r: Data) => r.n === cycle);
    if (!round) return { error: `Cycle ${JSON.stringify(input.cycle)} not found: pass the number in rsi.task evaluate.cycle`, status: 404 };
    if (d.members.find((m) => m.role === 'evaluate')?.catId !== ctx.catId || round.invocationId !== ctx.invocationId) return { error: 'Call rsi.task on the evaluation turn first', status: 403 };
    return conclude(state, d, { ...input, cycle }, now);
  }
  if (method === 'rsi.propose') {
    const cycle = Number(input.cycle), round = d.rounds.find((r: Data) => r.n === cycle);
    if (!round) return { error: `Cycle ${JSON.stringify(input.cycle)} not found: pass the number in rsi.task analyze.cycle`, status: 404 };
    if (round.analysis?.missing?.includes(ctx.catId)) {
      return { error: `第 ${round.n} 周期的方向讨论已超时收口（结论卡片已发出），本轮无法补交方向。`, status: 409 };
    }
    if (round.analysis?.turns?.[ctx.catId] !== ctx.invocationId) return { error: 'Call rsi.task on the direction turn first', status: 403 };
    return propose(state, d, { ...input, cycle }, ctx.catId, now);
  }
  if (method === 'rsi.version') {
    if (d.members.find((m) => m.role === 'iterate')?.catId !== ctx.catId || d.versionRequest?.invocationId !== ctx.invocationId) return { error: 'Call rsi.task on the version turn first', status: 403 };
    if (text(input.cannot)) {
      const who = d.members.find((m) => m.role === 'iterate')?.name || ctx.catId;
      // A repair the member cannot make goes to the evaluator instead.
      if (d.versionRequest.repair) {
        const preparation = d.versionRequest.repair.preparation;
        abandonRepair(state, d, `${who} 说修不了：${input.cannot}`, now);
        return preparation ? { ok: true, returned: true } : { ok: true, evaluating: true };
      }
      // A non-repair direction request that cannot be satisfied returns cleanly to pending decision without mutating versions or unpausing.
      const req = d.versionRequest;
      const round = d.rounds.find((r: Data) => r.n === req.cycle);
      delete d.versionRequest;
      if (!req.standalone && round && !d.rounds.some((r: Data) => r.n > round.n)) {
        round.decision = null;
        round.asked = now;
        if (d.objective.state === 'running') d.objective.state = 'pending';
        else if (d.objective.state === 'paused') d.objective.resumeTo = 'pending';
      }
      if (req.standalone) message(state, d, now, `独立版本请求已退回：${req.title}`, `${who}：${input.cannot}`, 'conclusion');
      else message(state, d, now, `第 ${req.cycle} 周期方向退回：${who} 无法按「${req.title}」出版本`, `${input.cannot}\n\n请重新在 RSI 页面或通过委托负责人选择方向。`, 'conclusion');
      syncObjective(state, d);
      return { ok: true, returned: true, cycle: req.cycle };
    }
    const configVal = input.config !== undefined ? input.config : text(input.configPath) ? input.configPath : undefined;
    if (!text(input.change) || input.commit !== undefined && (!text(input.commit) || !/^[a-f0-9]{7,40}$/i.test(input.commit)) || !(record(configVal) || text(configVal))) return { error: 'Provide change, optional git commit (7–40 hex characters), and config (JSON object or JSON file path / configPath)' };
    const standalone = d.versionRequest.standalone;
    if (standalone) {
      if (!input.commit) return { error: 'Independent registration requires a git commit' };
      if (input.baseVersion !== undefined && input.baseVersion !== d.versionRequest.baseVersion) return { error: 'Use the baseVersion approved in the independent version request' };
      if (['tier', 'order', 'seeds', 'skipControl', 'reservedSeeds', 'scenario'].some((k) => input[k] !== undefined)) {
        return { error: 'Submit cycle options separately in Step 5 after independent registration' };
      }
    }
    const selectedTier = tierOf(d, input);
    if (!selectedTier) return { error: 'Unknown tier' };
    const hypothesisId = input.hypothesisId ?? d.versionRequest.hypothesisId;
    const associationError = planAssociations(d, { ...(hypothesisId !== undefined ? { hypothesisIds: [hypothesisId] } : {}), ...(input.scenario !== undefined ? { scenario: input.scenario } : {}) });
    if (associationError) return { error: associationError };
    if (input.order !== undefined && !validOrder(input.order)) return { error: `order must be one of ${RUN_ORDERS.join(', ')}` };
    if (input.seeds !== undefined && !(Number.isInteger(input.seeds) && input.seeds >= 1 && input.seeds <= 20)) return { error: 'seeds must be an integer between 1 and 20' };
    if (input.skipControl !== undefined && typeof input.skipControl !== 'boolean') return { error: 'skipControl must be a boolean' };
    if (input.skipControl === true && selectedTier.requireControl) return { error: d.policy.tiers ? 'skipControl requires an optional-control tier' : 'skipControl is only allowed when tier is "explore"' };
    if (d.versionRequest.direct && input.reservedSeeds !== undefined) return { error: 'reservedSeeds is not allowed on direct execution fixes' };
    if (input.reservedSeeds !== undefined && selectedTier.id === tiersOf(d).at(-1)!.id) return { error: d.policy.tiers ? 'reservedSeeds requires a screening tier' : 'reservedSeeds is only allowed when tier is "explore"' };
    let aspects: string[] | undefined;
    if (input.aspects !== undefined) {
      if (!Array.isArray(input.aspects) || !input.aspects.length || input.aspects.some((a: unknown) => typeof a !== 'string' || !['object', 'observability', 'rubric'].includes(a))) {
        return { error: 'aspects must be a non-empty array of "object", "observability", or "rubric"' };
      }
      aspects = ['object', 'observability', 'rubric'].filter((k) => (input.aspects as string[]).includes(k));
    }
    const last = d.rounds.find((r: Data) => r.n === d.versionRequest.cycle);
    const tier = input.tier || (d.policy.tiers ? selectedTier.id : undefined);
    const skipControl = !selectedTier.requireControl && input.skipControl === true;
    const defaultSeeds = !selectedTier.requireControl ? last.plan.seeds.length : (d.policy.confirmSeeds || last.plan.seeds.length);
    const seedCount = typeof input.seeds === 'number' ? input.seeds : defaultSeeds;
    const scheduledSeeds = freshSeeds(d, seedCount);
    const reservedErr = validateReservedSeeds(d, input.reservedSeeds, scheduledSeeds);
    if (reservedErr) return { error: reservedErr };
    let baseVersion: string | undefined;
    if (input.baseVersion !== undefined) {
      if (!text(input.baseVersion) || !d.versions.some((v: Data) => v.id === input.baseVersion.trim())) {
        return { error: `Unknown baseVersion ${JSON.stringify(input.baseVersion)}: pass an existing version id such as ${d.objective.currentVersion}` };
      }
      baseVersion = input.baseVersion.trim();
    }
    const versionBlocks = parseDataBlocks(input.dataBlocks);
    if (versionBlocks.error) return { error: versionBlocks.error };
    if (input.role !== undefined && input.role !== 'baseline') return { error: 'Version role must be baseline' };
    const request = d.versionRequest;
    const id = `v${d.versions.length + 1}`;
    const derivedParent = resolveRsiParent(d, last, baseVersion, !!d.versionRequest.direct);
    const changes = record(input.changes) ? {
      ...(record(input.changes.pr) && text(input.changes.pr.id) ? { pr: { id: input.changes.pr.id, ...(text(input.changes.pr.url) ? { url: input.changes.pr.url } : {}), ...(text(input.changes.pr.title) ? { title: input.changes.pr.title } : {}), ...(text(input.changes.pr.state) ? { state: input.changes.pr.state } : {}) } } : {}),
      ...(Array.isArray(input.changes.files) ? { files: input.changes.files.filter((f: unknown) => record(f) && text(f.path)).map((f: Data) => ({ path: f.path, op: ['modify', 'add', 'delete', 'rename'].includes(f.op) ? f.op : 'modify', ...(typeof f.added === 'number' ? { added: f.added } : {}), ...(typeof f.removed === 'number' ? { removed: f.removed } : {}), ...(Array.isArray(f.hunks) ? { hunks: f.hunks } : {}) })) } : {}),
      ...(Array.isArray(input.changes.items) ? { items: input.changes.items.filter((it: unknown) => record(it) && text(it.name)).map((it: Data) => ({ op: ['set', 'add', 'del'].includes(it.op) ? it.op : 'set', name: it.name, ...(it.from !== undefined ? { from: String(it.from) } : {}), ...(it.to !== undefined ? { to: String(it.to) } : {}) })) } : {}),
    } : null;
    if (request.repair?.preparation && !input.commit) return { error: 'Preparation governance requires the git commit of the fix' };
    const hasNewerCycle = typeof request.cycle === 'number' && d.rounds.some((r: Data) => r.n > request.cycle);
    if (request.direct) {
      const target = d.versions.find((v: Data) => v.id === derivedParent);
      const revisions = (target.revisions ||= []);
      const revision = {
        rev: revisions.length + 1, commit: input.commit ?? executionVersion(target).commit ?? null, change: input.change,
        cycle: last.n, by: ctx.catId, at: now, executorRev: d.steps?.run?.rev, kind: request.repair ? 'repair' : 'execution',
        ...(changes ? { changes } : {}), ...(versionBlocks.data ? { dataBlocks: versionBlocks.data } : {}),
      };
      revisions.push(revision);
      last.govRevision = { version: target.id, rev: revision.rev };
      stampGovernance(last, d, ctx.catId, changes);
      if (hasNewerCycle) {
        if (request.repair) {
          Object.assign(last, { state: 'repaired', repairedBy: target.id });
          (d.repairs ||= []).push({ at: now, cycle: last.n, version: target.id, revision: revision.rev, signature: request.repair.signature });
        }
        delete d.versionRequest;
        message(state, d, now, `已登记执行修订 ${target.id} r${revision.rev}`, `${input.change}\n（已有更新周期，未改写现有下一周期计划。）`, 'plan');
        syncObjective(state, d);
        return { ok: true, version: target.id, revision: revision.rev, isolated: true };
      }
      const { reservedSeeds: _reserved, explicitSeeds: _explicit, requiresExplicitPlan: _required, cycleVars: _vars, workloadVars: _workloadVars,
        dataBlocks: _blocks, rerunOf: _rerun, variablePrediction: _prediction, slotsAA: _slotsAA, slotPolicy: _slotPolicy, frozen: _frozen, ...plan } = last.plan;
      const order = (input.order ?? plan.order) as (RunOrder | undefined);
      d.upcoming = { ...plan, groups: stripAppendedGroups(plan.groups), ...(order ? { order } : {}), baseline: false };
      if (request.repair) {
        Object.assign(last, { state: 'repaired', repairedBy: target.id });
        (d.repairs ||= []).push({ at: now, cycle: last.n, version: target.id, revision: revision.rev, signature: request.repair.signature });
        message(state, d, now, `执行修订 ${target.id} r${revision.rev}：重跑第 ${last.n} 周期的计划`, input.change, 'plan');
      } else {
        Object.assign(d.upcoming, { seeds: freshSeeds(d, last.plan.seeds.length), groups: [controlGroup(d)] });
        message(state, d, now, `已登记执行修订 ${target.id} r${revision.rev}`, input.change, 'plan');
      }
      if (last.plan.explicitSeeds) d.upcoming.requiresExplicitPlan = 'explicitSeeds';
      delete d.versionRequest;
      notifyAwaitingCycleVars(state, d, now, `执行修订 ${target.id} r${revision.rev} 已登记`);
      syncObjective(state, d);
      return { ok: true, version: target.id, revision: revision.rev };
    }
    const versionRecord: Data = { id, parent: derivedParent, change: input.change, commit: input.commit || null, config: configVal, at: now, current: false, status: 'proposed',
      ...(hypothesisId ? { hypothesisId } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(versionBlocks.data ? { dataBlocks: versionBlocks.data } : {}),
      ...(standalone ? { registration: standalone } : {}),
      ...(aspects ? { aspects } : {}),
      ...(changes ? { changes } : {}),
      ...(changes?.pr?.id ? { pr: changes.pr.id } : {}),
      ...(d.versionRequest.prediction ? { prediction: d.versionRequest.prediction } : {}) };
    d.versions.push(versionRecord);
    if (standalone) {
      delete d.versionRequest;
      if (!hasNewerCycle && d.upcoming) {
        delete d.upcoming.cycleVars;
        delete d.upcoming.workloadVars;
        d.upcoming.requiresExplicitPlan = 'registeredVersion';
      }
      message(state, d, now, `已登记独立候选 ${id}`, hasNewerCycle ? '已有更新周期，未改写现有下一周期计划。' : '下一周期从第 5 步显式提交计划。', 'plan');
      syncObjective(state, d);
      return { ok: true, version: id, ...(hasNewerCycle ? { isolated: true } : {}) };
    }
    if (last) {
      stampGovernance(last, d, ctx.catId, changes);
      last.govDataVersion = id;
      if (request.repair?.preparation) Object.assign(last, { state: 'repaired', repairedBy: id });
    }
    if (hasNewerCycle) {
      delete d.versionRequest;
      message(state, d, now, `已登记版本 ${id}`, '已有更新周期，未改写现有下一周期计划。', 'plan');
      syncObjective(state, d);
      return { ok: true, version: id, isolated: true };
    }
    const changeGroup = { id: 'change', label: input.change, version: id, vars: {}, control: false, confirm: false };
    const reservedSeeds = Array.isArray(input.reservedSeeds) && input.reservedSeeds.length ? [...(input.reservedSeeds as number[])] : undefined;
    const order = (input.order ?? last?.plan?.order) as (RunOrder | undefined);
    d.upcoming = {
      baseline: false,
      ...(hypothesisId ? { hypothesisIds: [hypothesisId] } : {}),
      ...(input.scenario ? { scenario: input.scenario } : {}),
      skipControl,
      ...(tier ? { tier } : {}),
      ...(order ? { order } : {}),
      ...(reservedSeeds ? { reservedSeeds } : {}),
      seeds: scheduledSeeds,
      groups: skipControl ? [changeGroup] : [controlGroup(d), changeGroup],
    };
    if (request.repair?.preparation && last.plan.quick) d.upcoming.quick = structuredClone(last.plan.quick);
    if (last?.plan.explicitSeeds) d.upcoming.requiresExplicitPlan = 'explicitSeeds';
    delete d.versionRequest;
    notifyAwaitingCycleVars(state, d, now, `新版本 ${id} 已登记并生成下一周期计划`);
    syncObjective(state, d);
    return { ok: true, version: id };
  }
  if (method === 'rsi.executor') {
    if (!claimed(d, 'run', ctx)) return { error: 'Call rsi.task on step 3 first; dependencies must be current', status: 403 };
    if (!executorInput(input)) return { error: 'Provide preflight, submit and collect templates; get/cancel/analyze, resultMap, timeout and poll (seconds), workloadVars (variable names) and method (one sentence, at most 240 characters) are optional' };
    if (d.executor.state === 'probing') return { error: 'Preflight is already running', status: 409 };
    registerExecutor(state, d, input);
    return { ok: true, state: 'probing' };
  }
  if (method !== 'rsi.submit') return { error: 'Unknown RSI tool' };
  if (input.step === 'hypotheses') {
    const refresh = d.hypothesisRefresh;
    if (refresh?.state !== 'pending' || refresh.id !== input.refreshId || refresh.member !== ctx.catId || refresh.invocationId !== ctx.invocationId)
      return { error: 'Call rsi.task on the current hypothesis refresh turn first', status: 409 };
    const issue = hypothesisBatchIssue(d, input.hypotheses);
    if (issue) return { error: issue };
    const counts = importHypotheses(d, input.hypotheses, ctx.catId, now, 'refresh');
    Object.assign(refresh, { state: 'done', finishedAt: now, ...counts });
    delete refresh.invocationId;
    return { ok: true, ...counts };
  }
  const section = currentStep(d, input);
  const own = !!d.objective.projectPath && (section !== 'goal' || !!d.objective.brief);
  if (input.hypotheses !== undefined && section !== 'goal' && section !== 'design') return { error: 'Initial hypotheses belong to Step 1 or Step 5' };
  if (!section || !claimed(d, section, ctx)) return { error: 'Call rsi.task for the current step; dependencies or execution changed', status: 409 };
  const rawItems = Array.isArray(input.items)
    ? input.items
    : input.items === undefined && record(input.values)
      ? Object.entries(input.values).map(([id, value]) => ({ id, value }))
      : input.items;
  if (!Array.isArray(rawItems) || !rawItems.length) {
    const preview = typeof rawItems === 'string' ? JSON.stringify(rawItems.slice(0, 60)) : typeof rawItems;
    return { error: `items must be a non-empty JSON array of objects (received ${Array.isArray(rawItems) ? 'empty array []' : preview}); pass items: [{id, value, facts?: ["依据：..."]}] or 2-level values: { "<id>": "<value>" }` };
  }
  const normalizedItems: (Data | null)[] = rawItems.map((p: unknown): Data | null => {
    if (!record(p)) return null;
    const facts = normalizeFacts(p.facts);
    if (facts === null) return null;
    const existing = d.prep.find((x) => x.section === section && x.id === p.id);
    const title = text(p.title) ? p.title : existing?.title || (own && text(p.id) ? p.id : undefined);
    return { ...p, ...(title !== undefined ? { title } : {}), ...(facts !== undefined ? { facts } : {}) };
  });
  const validNotes = (v: unknown) => v === undefined || typeof v === 'string' || (Array.isArray(v) && v.every(text));
  if (normalizedItems.some((p) => !p || !text(p.id) || !text(p.value)
    || p.rec !== undefined && !['explore', 'fixed', 'excluded'].includes(p.rec)
    || p.can !== undefined && !text(p.can) || p.tag !== undefined && !text(p.tag))
    || new Set(normalizedItems.map((p) => p!.id)).size !== normalizedItems.length
    || normalizedItems.some((p) => !d.prep.some((x) => x.section === section && x.id === p!.id) && (!own || !text(p!.title) || d.prep.some((x) => x.id === p!.id)))
    || d.prep.some((p) => p.section === section && !p.mine && !own && !normalizedItems.some((x) => x!.id === p.id))
    || !validNotes(input.unknowns) || !validNotes(input.next)) return { error: 'Submit all step items with non-empty values and valid facts/rec/can/tag; in a real project a new item needs its own id and a title' };
  const checkedItems = normalizedItems as Data[];
  if (section === 'run' && input.window !== undefined && !parseScheduleText(input.window)) return { error: 'Provide a valid window such as 不限制, 周一至周五 09:00–18:00；周六至周日 全天, 2026-11-21~2026-11-30 09:00–18:00, or 20:00–08:00' };
  if (input.goal !== undefined && !record(input.goal)) return { error: 'Invalid goal' };
  if (input.docs !== undefined && (!Array.isArray(input.docs) || input.docs.some((doc: unknown) => !record(doc) || !text(doc.id) || !text(doc.title) || !text(doc.body) || !['project', 'provided', 'feedback'].includes(doc.kind)))) return { error: 'Docs require id, title, body and kind' };
  if (section === 'rules' && (!record(input.metrics) || !text(input.metrics.version) || !Array.isArray(input.metrics.items) || !input.metrics.items.length
    || input.metrics.items.some((m: unknown) => !record(m) || !text(m.id) || !text(m.name) || !text(m.how) || !['up', 'down'].includes(m.dir) || m.guard !== undefined && typeof m.guard !== 'boolean' || m.guard && (typeof m.threshold !== 'number' || !Number.isFinite(m.threshold)))
    || input.metrics.items.some((m: Data) => m.minDelta !== undefined && !(typeof m.minDelta === 'number' && Number.isFinite(m.minDelta) && m.minDelta >= 0))
    || input.metrics.items.some((m: Data) => m.margin !== undefined && !(typeof m.margin === 'number' && Number.isFinite(m.margin) && m.margin >= 0))
    || !input.metrics.items.some((m: Data) => !m.guard)
    || new Set(input.metrics.items.map((m: Data) => m.id)).size !== input.metrics.items.length)) return { error: 'Step 4 requires metrics {version,items:[{id,name,how,dir:up|down,guard?,threshold?,minDelta?,margin?}]}; guardrails require a finite threshold; minDelta and margin are numbers ≥ 0' };
  if (section === 'rules' && input.metrics.items.some((m: Data) => m.minDelta !== undefined && m.margin !== undefined))
    return { error: '同一主指标不能同时设置 minDelta 和 margin：请选择最小有效提升或非劣效容差。' };
  const sliceSpecErr = section === 'rules' ? validateSliceSpecs(input.metrics.slices) : null;
  if (sliceSpecErr) return { error: sliceSpecErr };
  const deliveryIssue = section === 'rules' ? deliveryCriterionIssue(input.metrics) : null;
  if (deliveryIssue) return { error: deliveryIssue };
  // A real objective's stop target names a metric; step 4 must define it, or the target could never be checked.
  const stopMetric = section === 'rules' && d.objective.projectPath && STOP_TARGET.exec(d.objective.stop?.target || '')?.[1].trim();
  if (stopMetric && !input.metrics.items.some((m: Data) => m.id === stopMetric || m.name === stopMetric))
    return { error: `停止目标「${d.objective.stop.target}」里的指标「${stopMetric}」不在量尺里：把对应量尺的 id 或名称写成「${stopMetric}」，或请用户在页面上改「何时停」。` };
  if ((section === 'design' || section === 'baseline') && input.upcoming !== undefined && !validPlan(input.upcoming)) return { error: 'Invalid upcoming plan' };
  if (section === 'design' && !validPlan(input.upcoming)) return { error: 'Step 5 requires upcoming {groups:[{id,label,vars}],seeds:[integer]}' };
  if (input.specification !== undefined) {
    if (section !== 'design' || !record(input.specification)) return { error: 'specification belongs to Step 5' };
    const { tiers, scenarios, slots } = input.specification;
    if (tiers !== undefined) { const error = validateTiers(tiers); if (error) return { error }; }
    if (slots !== undefined) { const error = validateSlots(slots); if (error) return { error }; }
    if (scenarios !== undefined && (!Array.isArray(scenarios) || scenarios.some((s: unknown) => !text(s)) || new Set(scenarios).size !== scenarios.length)) return { error: 'specification.scenarios must contain distinct non-empty strings' };
  }
  if ((section === 'design' || section === 'baseline') && input.upcoming) {
    const projected = { ...d, policy: { ...d.policy, ...(section === 'design' ? input.specification : {}) } };
    const error = planAssociations(projected, input.upcoming);
    if (error) return { error };
    if (!tierOf(projected, input.upcoming)) return { error: 'Unknown tier in upcoming plan' };
    const seedIssue = explicitSeedIssue(d, input.upcoming);
    if (seedIssue) return { error: seedIssue };
  }
  const items = checkedItems.map((p: Data) => ({ ...d.prep.find((x) => x.id === p.id)!, ...p, section })) as PrepItem[];
  const joinNote = (v: unknown) => Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).join('\n') : v;
  const submission = { section, executionId: d.exec![section]!.id, items, unknowns: joinNote(input.unknowns) as string | undefined, next: joinNote(input.next) as string | undefined, ...(section === 'run' && input.window ? { window: input.window } : {}),
    ...(section === 'design' && input.specification ? { specification: input.specification } : {}),
    ...(section === 'goal' && input.goal ? { goal: input.goal } : {}), ...(section === 'rules' ? { metrics: input.metrics } : {}),
    ...(['design', 'baseline'].includes(section) && input.upcoming ? { upcoming: input.upcoming } : {}),
    ...(input.hypotheses !== undefined ? { hypotheses: input.hypotheses } : {}),
    ...(input.docs ? { docs: input.docs.map((doc: Data) => ({ ...doc, objectives: [d.objective.id], sources: doc.sources || [], by: ctx.catId })) } : {}) };
  if (section === 'run') {
    if (input.executor !== undefined) {
      if (!record(input.executor) || !executorInput(input.executor)) return { error: 'Invalid executor templates' };
      if (d.executor.state === 'probing') return { error: 'Preflight is already running', status: 409 };
      registerExecutor(state, d, input.executor);
    }
    if (d.executor.state !== 'passed') {
      d.executor.pending = submission;
      return { ok: true, state: 'awaiting-preflight', next: 'Call rsi_executor if it has not been registered.' };
    }
  }
  return submitInitStep(state, d.objective.id, { ...submission, ...(section === 'run' ? { executor: d.executor } : {}) }, now);
}

export function findRealObjective(state: RsiState, input: Data, ctx: ToolContext): Experiment | undefined {
  if (text(input.objectiveId)) {
    const target = state.experiments[input.objectiveId.trim()];
    return target?.objective.projectPath ? target : undefined;
  }
  return Object.values(state.experiments).find((x) => x.objective.projectPath && x.objective.thread === ctx.threadId);
}

function summarizeRound(round: Data) {
  return {
    n: round.n,
    state: round.state,
    aborted: round.aborted || null,
    version: round.version,
    start: round.start ?? null,
    end: round.end ?? null,
    plan: round.plan,
    ...(round.quick ? { quick: quickSummary(round) } : {}),
    ...(round.skipped ? { skipped: round.skipped } : {}),
    runs: (round.runs || []).map((r: Data) => ({
      id: r.id,
      group: r.group,
      seed: r.seed,
      state: r.state,
      jobId: r.jobId || null,
      cancelResult: r.cancelResult || null,
      retries: r.retries || 0,
      error: r.error || null,
      metrics: r.metrics || {},
    })),
    report: round.report ? {
      verdict: round.report.verdict,
      ...(round.report.disposition ? { disposition: round.report.disposition } : {}),
      ...(round.report.tag ? { tag: round.report.tag } : {}),
      headline: round.report.headline,
      ...(round.report.rejectionReason ? { rejectionReason: round.report.rejectionReason } : {}),
      agree: round.report.agree,
      confirmation: round.report.confirmation || null,
      directions: (round.report.directions || []).map((x: Data) => ({
        id: x.id,
        title: x.title,
        kind: x.kind || null,
        target: x.target || null,
        ...hypothesisFields(x),
        by: x.by || null,
      })),
    } : null,
    decision: round.decision || null,
    analysis: round.analysis ? {
      waiting: round.analysis.waiting || [],
      missing: round.analysis.missing || [],
      since: round.analysis.since ?? null,
      claimed: Object.keys(round.analysis.turns || {}),
    } : null,
  };
}

// Pure read-only status snapshot for any member under the authenticated owner; zero state mutations.
export function statusAction(state: RsiState, raw: Data, ctx: ToolContext): Data {
  const input: Data = Object.fromEntries(Object.entries(raw || {}).map(([k, v]) => [k, structured(v)]));
  if (text(input.objectiveId)) {
    const d = findRealObjective(state, input, ctx);
    if (!d) return { error: `RSI objective ${JSON.stringify(input.objectiveId)} not found`, status: 404 };
    return projectStatus(d, input);
  }
  const inThread = findRealObjective(state, {}, ctx);
  if (!inThread) {
    const objectives = Object.values(state.experiments).filter((x) => x.objective.projectPath).map((x) => ({
      id: x.objective.id,
      name: x.objective.name,
      state: x.objective.state,
      round: x.objective.round,
      currentVersion: x.objective.currentVersion,
      thread: x.objective.thread || null,
      projectPath: x.objective.projectPath,
      manager: x.policy?.manager?.catId || null,
    }));
    return { objectives };
  }
  return projectStatus(inThread, input);
}

function projectStatus(d: Experiment, input: Data): Data {
  const scope = input.scope === undefined ? 'full' : input.scope;
  if (scope !== 'full' && scope !== 'brief') return { error: 'scope must be "brief" or "full"', status: 400 };
  let sinceIdx = 0;
  if (input.sinceVersion !== undefined) {
    if (!text(input.sinceVersion)) return { error: 'sinceVersion must be a non-empty version id', status: 400 };
    const idx = d.versions.findIndex((v: Data) => v.id === input.sinceVersion.trim());
    if (idx < 0) return { error: `Unknown sinceVersion ${JSON.stringify(input.sinceVersion)}`, status: 400 };
    sinceIdx = idx + 1;
  }
  let versionsLimit: number | undefined;
  if (input.versionsLimit !== undefined) {
    const n = Number(input.versionsLimit);
    if (!Number.isInteger(n) || n < 1) return { error: 'versionsLimit must be a positive integer', status: 400 };
    versionsLimit = n;
  } else if (scope === 'brief' && input.sinceVersion === undefined) {
    versionsLimit = 12;
  }
  let targetRound: Data | null = null;
  if (input.cycle !== undefined) {
    const n = Number(input.cycle);
    if (!Number.isInteger(n) || n < 1) return { error: 'cycle must be a positive integer', status: 400 };
    const found = d.rounds.find((r: Data) => r.n === n);
    if (!found) return { error: `Cycle ${n} not found`, status: 404 };
    targetRound = found;
  } else if (d.rounds.length) {
    targetRound = d.rounds.at(-1)!;
  }
  const readiness = progressView(d, Date.now());
  const slicedVersions = d.versions.slice(sinceIdx);
  const visibleVersions = versionsLimit !== undefined ? slicedVersions.slice(-versionsLimit) : slicedVersions;
  const lastRoundOf = (vid: string) => {
    for (let i = d.rounds.length - 1; i >= 0; i--) if (d.rounds[i].version === vid) return d.rounds[i];
    return null;
  };
  const active = {
    ...readiness,
    versionRequest: d.versionRequest ? {
      cycle: d.versionRequest.cycle,
      title: d.versionRequest.title,
      direct: !!d.versionRequest.direct,
      repair: !!d.versionRequest.repair,
      claimed: !!d.versionRequest.invocationId,
      ...(d.versionRequest.standalone ? { standalone: d.versionRequest.standalone, baseVersion: d.versionRequest.baseVersion } : {}),
    } : null,
  };
  const mapVersion = (v: Data, brief: boolean) => {
    const lr = lastRoundOf(v.id);
    const disposition = v.disposition || lr?.report?.disposition || null;
    const tag = v.tag || lr?.report?.tag || null;
    return {
      id: v.id,
      ...(v.role ? { role: v.role } : {}),
      hypothesisId: v.hypothesisId ?? null,
      parent: v.parent ?? null,
      commit: v.commit || null,
      status: v.status || null,
      current: !!v.current,
      ...(Array.isArray(v.aspects) && v.aspects.length ? { aspects: v.aspects } : {}),
      ...(disposition ? { disposition } : {}),
      ...(tag ? { tag } : {}),
      ...(v.annotatedBy ? { annotatedBy: v.annotatedBy } : {}),
      ...(v.registration ? { registration: v.registration } : {}),
      ...(v.revisions?.length ? (brief ? { revision: v.revisions.at(-1).rev, executionCommit: v.revisions.at(-1).commit } : { revisions: v.revisions }) : {}),
      change: brief ? clipTitle(v.change || '', 80, v.id) : (v.change || ''),
    };
  };
  const explorations = (d.explorations || []).map(explorationBrief);
  const closeoutReport = d.objective.state === 'done'
    ? (d.closeoutReport || buildCloseoutReport(d, d.objective.stopReason?.at || Date.now(), d.objective.stopReason?.by || 'RSI'))
    : null;
  if (scope === 'brief') {
    const briefRound = targetRound ? {
      tier: targetRound.tier ?? null, scenario: targetRound.scenario ?? null, hypothesisIds: targetRound.hypothesisIds || [],
      n: targetRound.n,
      state: targetRound.state,
      aborted: targetRound.aborted || null,
      version: targetRound.version,
      verdict: targetRound.report?.verdict || null,
      ...(targetRound.report?.disposition ? { disposition: targetRound.report.disposition } : {}),
      ...(targetRound.report?.tag ? { tag: targetRound.report.tag } : {}),
      headline: targetRound.report?.headline ? clipTitle(targetRound.report.headline, 120, '') : null,
      decision: targetRound.decision ? { pick: targetRound.decision.pick, directionId: targetRound.decision.directionId || null } : null,
      runsCount: (targetRound.runs || []).length,
      failedCount: (targetRound.runs || []).filter((r: Data) => r.state === 'failed').length,
      partialCount: (targetRound.runs || []).filter((r: Data) => r.state === 'done' && !!r.error).length,
    } : null;
    return {
      scope: 'brief',
      hypotheses: hypothesisViews(d), specification: { tiers: tiersOf(d), scenarios: d.policy.scenarios || [] },
      objective: {
        id: d.objective.id,
        name: d.objective.name,
        state: d.objective.state,
        round: d.objective.round,
        currentVersion: d.objective.currentVersion,
        thread: d.objective.thread || null,
        ...(d.objective.stopReason ? { stopReason: d.objective.stopReason } : {}),
        ...(closeoutReport ? { hasCloseoutReport: true } : {}),
      },
      prepSettled: readiness.prepSettled,
      active,
      versionsTotal: d.versions.length,
      versions: visibleVersions.map((v: Data) => mapVersion(v, true)),
      explorationsTotal: explorations.length,
      explorations: explorations.slice(-1),
      round: briefRound,
    };
  }
  const delivery = targetRound && currentDeliveryJudgment(roundMetrics(d, targetRound), targetRound);
  const round = targetRound ? { ...summarizeRound(targetRound), dataNodes: cycleDataNodes(d.versions, targetRound), tier: targetRound.tier ?? null, scenario: targetRound.scenario ?? null, hypothesisIds: targetRound.hypothesisIds || [],
    readouts: cycleGroupReadouts(d, targetRound),
    ...(targetRound.supplementary ? { supplementary: true, ...(targetRound.supplementaryOf ? { supplementaryOf: targetRound.supplementaryOf } : {}) } : {}),
    ...(typeof targetRound.cardHours === 'number' ? { cardHours: targetRound.cardHours } : {}),
    ...(Array.isArray(targetRound.appends) && targetRound.appends.length ? { appends: targetRound.appends } : {}),
    ...(delivery ? { delivery, deliveryReviews: targetRound.deliveryReviews || [] } : {}) } : null;
  return {
    objective: {
      id: d.objective.id,
      name: d.objective.name,
      state: d.objective.state,
      resumeTo: d.objective.resumeTo || null,
      round: d.objective.round,
      currentVersion: d.objective.currentVersion,
      projectPath: d.objective.projectPath,
      ...(d.objective.brief ? { brief: d.objective.brief } : {}),
      thread: d.objective.thread || null,
      stop: d.objective.stop || null,
      stopReason: d.objective.stopReason || null,
      budget: d.objective.budget || null,
    },
    hypotheses: hypothesisViews(d), specification: { tiers: tiersOf(d), scenarios: d.policy.scenarios || [] },
    championVsBaseline: championVsBaseline(d),
    hypothesisRefresh: d.hypothesisRefresh ? { state: hypothesisRefreshState(d.hypothesisRefresh, Date.now()), added: d.hypothesisRefresh.added, updated: d.hypothesisRefresh.updated } : null,
    ...(closeoutReport ? { closeoutReport } : {}),
    policy: {
      manager: d.policy?.manager || null,
      auto: d.policy?.auto ?? null,
      repair: d.policy?.repair ?? null,
      requireCycleVars: !!d.policy?.requireCycleVars,
      schedule: d.policy?.schedule || null,
    },
    members: d.members.map((m) => ({ role: m.role, catId: m.catId, name: m.name, ...(m.handle ? { handle: m.handle } : {}) })),
    stepMembers: d.stepMembers || {},
    executor: {
      state: d.executor.state,
      off: !!d.executor.off,
      commands: d.executor.commands || null,
      timeout: d.executor.timeout ?? null,
      poll: d.executor.poll ?? null,
      failureField: d.executor.failureField ?? null,
      resultMap: d.executor.resultMap || [],
      workloadVars: d.executor.workloadVars || [],
      method: d.executor.method ?? null,
      probe: d.executor.probe ? { at: d.executor.probe.at, error: d.executor.probe.error } : null,
    },
    prepSettled: readiness.prepSettled,
    steps: d.plan.map((p, i) => ({
      step: i + 1,
      k: p.k,
      rev: d.steps?.[p.k]?.rev ?? 0,
      stale: !!d.steps?.[p.k]?.stale,
      redo: !!d.steps?.[p.k]?.redo,
      member: stepMemberOf(d, p.k)?.catId || null,
      exec: d.exec?.[p.k] ? { state: d.exec[p.k]!.state, by: d.exec[p.k]!.by } : null,
      pendingHumanItems: d.prep
        .filter((x) => x.section === p.k && x.neededFrom === 'human' && x.state !== 'confirmed')
        .map((x) => ({ id: x.id, title: x.title, state: x.state })),
    })),
    active,
    upcoming: d.upcoming || null,
    versionsTotal: d.versions.length,
    versions: visibleVersions.map((v: Data) => mapVersion(v, false)),
    explorationsTotal: explorations.length,
    explorations,
    round,
  };
}

// Reading one exploration back in full: members and the delegated manager see what was recorded (readings, links,
// validation links, revisions), not only the status index, without any write.
export function exploreRead(state: RsiState, raw: Data, ctx: ToolContext): Data {
  const d = findRealObjective(state, raw, ctx);
  if (!d) return { error: text(raw?.objectiveId) ? `RSI objective ${JSON.stringify(raw.objectiveId)} not found` : 'No real RSI objective in this thread; pass objectiveId', status: 404 };
  if (!memberOf(d, ctx.catId) && d.policy?.manager?.catId !== ctx.catId) return { error: 'Not an objective member', status: 403 };
  const id = typeof raw?.id === 'string' ? raw.id.trim() : '';
  if (!id) return { error: 'Provide the id of the exploration to get', status: 400 };
  const x = (d.explorations || []).find((e: Data) => e.id === id);
  return x ? { ok: true, exploration: structuredClone(x) } : { error: `Exploration ${JSON.stringify(id)} not found`, status: 404 };
}

// Exploration records (DESIGN §0.2 第 6 条): any member records in one call, in or across threads, without a turn, cycle or
// confirmation; the author or the delegated manager edits. The console runs the same checks as the owner.
export function exploreAction(state: RsiState, raw: Data, ctx: ToolContext, now: number): Data {
  // Only the list fields may arrive as JSON text; a title or summary that starts with "[" stays text.
  const input: Data = { ...raw, ...Object.fromEntries(['observations', 'links', 'validationRefs'].filter((k) => raw?.[k] !== undefined).map((k) => [k, structured(raw[k])])) };
  const d = findRealObjective(state, input, ctx);
  if (!d) return { error: text(input.objectiveId) ? `RSI objective ${JSON.stringify(input.objectiveId)} not found` : 'No real RSI objective in this thread; pass objectiveId', status: 404 };
  const member = memberOf(d, ctx.catId), manager = d.policy?.manager?.catId === ctx.catId;
  if (!member && !manager) return { error: 'Not an objective member', status: 403 };
  return exploration(d, input.op, input, { by: ctx.catId, member, manager }, now);
}

const DELEGATED_OPS = new Set([
  'slots', 'slotsAA', 'governPreparation', 'expDecide', 'prepConfirm', 'initStepRefresh', 'initRetry', 'stepMember', 'life', 'runCycle', 'submitGroups', 'appendGroups', 'evalAgain', 'discussAgain', 'versionAgain', 'requestVersion', 'lineageFix', 'cycleVars', 'promote', 'requireCycleVars', 'abortCycle', 'hypothesis', 'confirmCleanup', 'brief', 'baselineRole', 'refreshHypotheses', 'skipGroup', 'rerunSkipped',
]);

// Delegated operator control: strictly gated to the owner-designated policy.manager catId.
export function operateAction(state: RsiState, raw: Data, ctx: ToolContext, now: number): Data {
  const input: Data = Object.fromEntries(Object.entries(raw || {}).map(([k, v]) => [k, structured(v)]));
  const d = findRealObjective(state, input, ctx);
  if (!d) return { error: 'No matching real RSI objective found', status: 404 };
  const manager = d.policy?.manager;
  if (!manager?.catId || manager.catId !== ctx.catId) {
    return {
      error: manager?.catId
        ? `Only the owner-designated manager (${manager.name || manager.catId}) may call rsi_operate`
        : 'No delegated manager is set for this objective; the owner must select policy.manager in the RSI console first',
      status: 403,
    };
  }
  const op = typeof input.op === 'string' ? input.op.trim() : '';
  if (!DELEGATED_OPS.has(op)) {
    return { error: `Unsupported rsi_operate op ${JSON.stringify(op)}; allowed: ${[...DELEGATED_OPS].join(', ')}`, status: 400 };
  }
  const project = Object.keys(state.objectives).find((k) => state.objectives[k].some((o) => o.id === d.objective.id)) || d.objective.projectId;
  const query = { project, pick: `obj:${d.objective.id}` };
  const actor = `${manager.name || ctx.catId}（受托）`;

  if (op === 'requestVersion') {
    const title = text(input.title) ? input.title.trim() : '';
    const note = text(input.note) ? input.note.trim() : '';
    const baseVersion = text(input.baseVersion) ? input.baseVersion.trim() : '';
    if (!title || title.length > 240 || !note || note.length > 240) {
      return { error: 'requestVersion requires title and note of 1–240 characters', status: 400 };
    }
    if (!d.versions.some((v: Data) => v.id === baseVersion)) return { error: 'Provide an existing baseVersion', status: 400 };
    const member = d.members.find((m) => m.role === 'iterate');
    if (!member?.catId) return { error: 'Assign a governance execution member first', status: 409 };
    const last = d.rounds.at(-1);
    const activeCycle = d.rounds.some((r: Data) => ['planned', 'running', 'aborting', 'evaluating', 'interrupted'].includes(r.state)
      || r.report && !r.decision);
    const lastSettled = last?.state === 'done'
      ? !!last.decision && !last.decision.deferred
      : last?.state === 'aborted' && !last.report;
    if (!last || !lastSettled || d.versionRequest || d.candidate || activeCycle
      || !['running', 'paused', 'ready'].includes(d.objective.state) || !prepSettled(d)) {
      return { error: 'Independent registration requires a settled objective with no active cycle, candidate or version request', status: 409 };
    }
    d.versionRequest = { cycle: last.n, since: now, title, baseVersion, standalone: { by: actor, note, at: now } };
    enqueue(state, d, 'agent', { member: member.catId, cycle: last.n, action: 'version',
      message: { title: '登记独立候选版本', body: `${mention(member)} ${title}。谱系父版本 ${baseVersion}。依据：${note}。先调用 rsi_task 认领，再调用 rsi_version 登记提交。` } });
    syncObjective(state, d);
    return { ok: true, cycle: last.n, baseVersion };
  }

  if (op === 'prepConfirm') {
    if (text(input.itemId)) {
      const res = act(state, { op: 'prep', objective: d.objective.id, id: input.itemId.trim(), action: 'confirm' }, query, now, actor);
      return res.error ? res : { ok: true, confirmed: [input.itemId.trim()], prepSettled: prepSettled(d) };
    }
    const section = input.section !== undefined ? currentStep(d, { step: input.section }) : undefined;
    if (!section) return { error: 'Provide itemId or valid section (1–7 or goal/scope/run/rules/design/feedback/baseline)' };
    const pending = d.prep.filter((x) => x.section === section && x.neededFrom === 'human' && x.state !== 'confirmed');
    const confirmed: string[] = [];
    for (const item of pending) {
      const res = act(state, { op: 'prep', objective: d.objective.id, id: item.id, action: 'confirm' }, query, now, actor);
      if (res.error) return res;
      confirmed.push(item.id);
    }
    return { ok: true, section, confirmed, prepSettled: prepSettled(d) };
  }
  if (op === 'expDecide') {
    const n = Number(input.n);
    if (!Number.isInteger(n) || n < 1) return { error: 'Provide cycle number n' };
    const pick = typeof input.pick === 'string' ? input.pick : '';
    if (!['direction', 'same', 'info', 'addVar', 'metric', 'goal'].includes(pick)) return { error: 'Invalid pick' };
    if (pick !== 'direction' && pick !== 'same' && !text(input.note)) return { error: 'Provide note for info/addVar/metric/goal decisions' };
    return act(state, { op: 'expDecide', objective: d.objective.id, n, pick, directionId: input.directionId, note: input.note }, query, now, actor);
  }
  if (op === 'life') {
    const action = typeof input.action === 'string' ? input.action : '';
    if (!['start', 'pause', 'resume', 'retry'].includes(action)) return { error: 'life action must be start, pause, resume, or retry', status: 400 };
    return act(state, { op: 'life', objective: d.objective.id, action }, query, now, actor);
  }
  if (op === 'stepMember') {
    const k = currentStep(d, { step: input.k ?? input.section });
    if (!k || !text(input.catId)) return { error: 'Provide valid step k/section and catId' };
    const known = [
      ...d.members,
      ...Object.values<Data>(d.stepMembers || {}),
      ...(d.policy?.manager ? [d.policy.manager] : []),
    ].filter((m) => m?.catId).map((m) => ({ id: m.catId, name: m.name, model: m.model, handle: m.handle }));
    return act(state, { op: 'stepMember', objective: d.objective.id, k, v: input.catId.trim(), cats: known }, query, now, actor);
  }
  if (op === 'initStepRefresh' || op === 'initRetry') {
    const k = currentStep(d, { step: input.k ?? input.section });
    if (!k) return { error: 'Provide valid step k/section (1–7 or section name)' };
    return act(state, { op, objective: d.objective.id, k, ...(input.force !== undefined ? { force: input.force } : {}) }, query, now, actor);
  }
  if (op === 'lineageFix') {
    const annotatedBy = text(input.annotatedBy) ? input.annotatedBy.trim() : `${manager.name || ctx.catId}（回填）`;
    return act(state, { op: 'lineageFix', objective: d.objective.id, patches: input.patches, annotatedBy }, query, now, actor);
  }
  if (op === 'brief') return act(state, { op, objective: d.objective.id, brief: input.brief }, query, now, actor);
  if (op === 'baselineRole') return act(state, { op, objective: d.objective.id, version: input.version, role: input.role }, query, now, actor);
  if (op === 'refreshHypotheses') return act(state, { op, objective: d.objective.id }, query, now, actor);
  if (op === 'hypothesis') return act(state, { ...input, op, objective: d.objective.id }, query, now, actor);
  if (op === 'confirmCleanup') return act(state, { op, objective: d.objective.id, n: input.n, runId: input.runId, jobId: input.jobId, note: input.note }, query, now, actor);
  if (op === 'slots') return act(state, { op, objective: d.objective.id, slots: input.slots ?? null }, query, now, actor);
  if (op === 'slotsAA') return act(state, { op, objective: d.objective.id, soloCycle: input.soloCycle, parallelCycle: input.parallelCycle }, query, now, actor);
  if (op === 'governPreparation') return act(state, { op, objective: d.objective.id, n: input.n, kind: input.kind, note: input.note }, query, now, actor);
  if (op === 'skipGroup') return act(state, { op, objective: d.objective.id, n: input.n, group: input.group, reason: input.reason }, query, now, actor);
  if (op === 'abortCycle') return act(state, { op, objective: d.objective.id, reason: input.reason, note: input.note }, query, now, actor);

  if (op === 'cycleVars') {
    return act(state, { op: 'cycleVars', objective: d.objective.id, vars: input.vars }, query, now, actor);
  }
  if (op === 'requireCycleVars') {
    return act(state, { op: 'requireCycleVars', objective: d.objective.id, enabled: input.enabled }, query, now, actor);
  }
  if (op === 'submitGroups' || op === 'appendGroups') {
    return act(state, { ...input, op, objective: d.objective.id, actorCatId: ctx.catId }, query, now, actor);
  }
  if (op === 'promote') {
    return act(state, { op: 'promote', objective: d.objective.id, version: input.version, cycle: input.cycle, group: input.group, questionId: input.questionId, note: input.note }, query, now, actor);
  }
  return act(state, { op, objective: d.objective.id, ...(input.n !== undefined ? { n: input.n } : {}) }, query, now, actor);
}
