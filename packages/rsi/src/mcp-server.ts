import { EXPORT_TOOL } from './export-schema.js';
export interface RsiMcpActionClient {
  invoke(
    method: string,
    input: unknown,
    call?: { readonly signal?: AbortSignal; readonly _meta?: unknown },
  ): Promise<unknown>;
}

export interface McpTransport {
  start?(): Promise<void>;
  send(message: Record<string, unknown>): Promise<void>;
  close?(): Promise<void>;
  onmessage?: (message: unknown, extra?: unknown) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;
}

export interface RsiMcpToolDef {
  readonly name: string;
  readonly method: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const RSI_MCP_VERSION = '0.1.0-alpha.85';

const REJECTION_REASON = { type: 'string', maxLength: 600, description: '淘汰原因，写明具体指标及越线值。' };
const HYPOTHESIS_FIELDS = {
  category: { type: 'string', maxLength: 120, description: '优化方向分类。' },
  method: { type: 'string', maxLength: 300, description: '方法或策略。' },
  source: { type: 'string', maxLength: 600, description: '论文、资料或思路文字。' },
  summary: { type: 'string', maxLength: 240, description: '格子的一句话说明。' },
  rejectionReason: REJECTION_REASON,
  refs: { type: 'array', maxItems: 20, items: {
    type: 'object', additionalProperties: false, required: ['kind'], properties: {
      kind: { type: 'string', enum: ['external', 'experiment'] },
      url: { type: 'string', maxLength: 2048 }, label: { type: 'string', maxLength: 240 },
      cycle: { type: 'integer', minimum: 1 }, group: { type: 'string', minLength: 1 },
    },
    description: 'external 需要 url，experiment 需要 cycle，可加具体 group。',
  } },
};

const HYPOTHESIS_BATCH_SCHEMA = {
  type: 'array', maxItems: 24,
  items: { type: 'object', additionalProperties: false, required: ['key', 'title', 'summary'], properties: {
    key: { type: 'string', description: '稳定来源标识，小写字母、数字、点、下划线或短横线。' },
    title: { type: 'string', minLength: 1, maxLength: 240 }, ...HYPOTHESIS_FIELDS,
  } },
};

const DATA_BLOCKS_SCHEMA = {
  type: 'object', additionalProperties: true,
  description: '可选结构化节点数据 { tables: [{title,columns:[{key,label,unit?,align?}],rows}], kv:[{label,value,tone?}], refs:[{label,url}] }。',
};

const BRIEF_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: Object.fromEntries(['background', 'references', 'primaryOutput', 'baselineNote', 'priorOptimizations']
    .map(key => [key, { type: 'string', maxLength: 4000 }])),
};

const OPTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['k', 'title', 'why'],
  properties: {
    k: { type: 'string', minLength: 1, description: '方向唯一标识（同一周期内互异）。' },
    title: { type: 'string', minLength: 1, description: '一句话方向标题。' },
    why: { type: 'string', minLength: 1, description: '依据与预期收益说明。' },
    ...HYPOTHESIS_FIELDS,
    kind: { type: 'string', enum: ['code', 'variable', 'metric', 'goal', 'discriminate', 'execution'] },
    target: { type: 'string', minLength: 1, description: '要改的对象名（如 lr、serve_bge.py）。' },
    baseVersion: { type: 'string', minLength: 1, description: '可选实验谱系起点版本 ID（如 "v22"）；指明该方向在实验逻辑上从哪一版演化/分叉。' },
    expect: { type: 'object', additionalProperties: true, description: '可选数值预测 { lo, hi, metric? }。' },
    cites: { type: 'array', items: { type: 'string', minLength: 1 }, description: '引用的历史周期资料库 id。' },
  },
};

export const RSI_MCP_TOOLS: readonly RsiMcpToolDef[] = [
  {
    name: 'rsi_task',
    method: 'rsi.task',
    description:
      '被 RSI 叫醒后首先调用 {}。只在评估项 thread 内、轮到你的成员身份下可用。返回项目目录、当前步骤、条目格式、依赖版本，以及评估/分析/出版本所需的全部上下文，并认领本轮任务。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        cycle: { type: 'integer', minimum: 1, description: '可选周期号：有多个待评估或待讨论周期时，指定要认领的周期。' },
      },
    },
  },
  {
    name: 'rsi_submit',
    method: 'rsi.submit',
    description:
      '提交 rsi_task 分给你的初始化步骤（1–7 或 goal/scope/run/rules/design/feedback/baseline）。推荐扁平 2–3 层 JSON：items 每项只需 { id, title?, value, facts?: ["依据：..."], rec?, can?, tag? }；已有条目也可用 2 层 values: { "<id>": "<值>" } 简写。unknowns/next 用字符串数组逐条列出。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['step'],
      properties: {
        step: {
          type: 'string',
          description: '步骤编号 "1"–"7" 或阶段名 goal/scope/run/rules/design/feedback/baseline，或刷新任务的 hypotheses。',
        },
        refreshId: { type: 'string', description: 'step=hypotheses 时使用 rsi_task 返回的刷新请求 ID。' },
        hypotheses: HYPOTHESIS_BATCH_SCHEMA,
        items: {
          type: 'array',
          minItems: 1,
          description: '本步提交条目列表（最多 3 层：items[] -> item -> facts[] 字符串）。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'value'],
            properties: {
              id: { type: 'string', minLength: 1 },
              title: { type: 'string', minLength: 1 },
              value: { type: 'string', minLength: 1 },
              facts: {
                type: 'array',
                items: { type: 'string', minLength: 1 },
                description: '扁平依据条目，如 ["依据：README", "代码：serve_bge.py"]。',
              },
              can: { type: 'string' },
              rec: { type: 'string', enum: ['explore', 'fixed', 'excluded'] },
              tag: { type: 'string' },
            },
          },
        },
        values: {
          type: 'object',
          additionalProperties: { type: 'string', minLength: 1 },
          description: '2 层快捷写法：对已有条目直接传 { "<itemId>": "<value>" }，可替代 items。',
        },
        unknowns: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: '本步尚未确认的未决项（逐条数组）。',
        },
        next: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: '本步推荐的下一步动作（逐条数组）。',
        },
        window: { type: 'string', description: '第 3 步运行时段，如 "不限制"、"20:00–08:00"。' },
        goal: { type: 'object', additionalProperties: true, description: '可选目标补充对象。' },
        executor: { type: 'object', additionalProperties: true, description: '第 3 步可选内联执行器命令对象。' },
        metrics: { type: 'object', additionalProperties: true, description: '第 4 步量尺定义 { version, items, slices?, delivery? }；slices 声明分档量尺 [{ id, name, axis, axisUnit?, stats: [{ id, name, unit?, dir: up|down, threshold?, primary? }] }]。delivery 声明 { table, best, limits: [{ stat, dir: up|down, threshold }], readouts }；从同一张曲线表按每个种子选择满足 limits 的最佳实测点。' },
        specification: { type: 'object', additionalProperties: false, properties: { tiers: { type: 'array', items: { type: 'object', additionalProperties: true } }, scenarios: { type: 'array', items: { type: 'string' } } }, description: '第 5 步实验规约。tiers 为有序层级：id/label/requireControl/seedPolicy(fresh|fixed)/requireCycleVars；高一级必须 promoteFrom 指向前级，promotion 可设 verdicts、minCycles、sameScenario；resourceVars 显式列出可随层级变化的资源/拓扑参数（如 lease/cards，关联层级须声明同一份分类），其他有效参数必须一致。末级必须对照+新种子。' },
        upcoming: { type: 'object', additionalProperties: true, description: '第 5/7 步下一周期计划 { groups, seeds, explicitSeeds?, order?, tier?, scenario?, hypothesisIds?, dataBlocks?, quick?: { vars, timeoutSec }, comparison?: { dataset?, spec? } }；组可声明 role: baseline，或单独覆盖 comparison。explicitSeeds=true 保留提交的未用种子。quick 对每组快测一次，timeoutSec 为 30–900 秒，vars 仅用于快测。order 可选 grouped（默认，按组连续）/ interleaved（逐 seed 同序 AB/AB）/ balanced（逐 seed 平衡交错 AB/BA/AB/BA）。' },
        docs: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '可选附带项目/参考文档。' },
      },
    },
  },
  {
    name: 'rsi_executor',
    method: 'rsi.executor',
    description:
      '第 3 步调用 rsi_task 后登记本机执行方式，必填 preflight / submit / collect，选填 get / cancel / analyze / resultMap / failureField / timeout / poll / workloadVars / method。带 commit 的版本在独立 git worktree（cwd）运行，支持占位符 {config}/{run}/{seed}/{job}/{start}/{end}/{harness}/{version}/{commit}；注意 {harness} 仅用于定位测量脚本，被测代码必须从当前工作目录 cwd（或按 {version}/{commit}）取，脚本严禁按自身所在路径（如 $(dirname "$0")/..）去定位或部署被测包，否则对照组会静默跑成新版本代码。同步前台 submit 省略 get（get 仅用于异步作业轮询），analyze 仅用于失败诊断。提交后立即触发 preflight 预检。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['preflight', 'submit', 'collect'],
      properties: {
        preflight: { type: 'string', minLength: 1, description: '预检命令（支持 {harness}/{version}/{commit}）。可只输出一个 JSON 对象上报实测运行环境：{ python?, driver?, dataVersion?, machine?, chip? }；引用旧读数时按它核对运行环境。' },
        submit: { type: 'string', minLength: 1, description: '执行命令，支持占位符 {config}、{run}、{seed}、{harness}、{version}、{commit}。' },
        collect: { type: 'string', minLength: 1, description: '无空格 JSON 路径模板（如 {run}/metrics.json）或输出 JSON 的采集命令（支持 {harness}/{version}/{commit}）；支持 metrics 与可选分档输出 slices: { "<tableId>": [{ at, values: { "<stat>": number }, pass? }] }。' },
        get: { type: 'string', minLength: 1, description: '仅异步作业轮询用（使用 {job}，支持 {harness}/{version}/{commit}）；同步前台 submit 请省略。' },
        cancel: { type: 'string', minLength: 1, description: '超时/失败/停止时的清理命令（支持 {job}、{run}、{harness}）。' },
        analyze: { type: 'string', minLength: 1, description: '仅失败后调用的错误诊断命令（输出短文本，勿填 collect）。' },
        failureField: { type: 'string', minLength: 1, description: '可选 JSON 失败字段路径。' },
        timeout: { type: 'integer', minimum: 1, description: '单次运行超时秒数。' },
        poll: { type: 'integer', minimum: 1, description: '异步轮询间隔秒数。' },
        workloadVars: { type: 'array', items: { type: 'string', minLength: 1 }, description: '可选：决定负载的变量名（如 token 长度、发包方式）。这些变量取值不同的两组与测试集不同一样，不作比较。' },
        method: { type: 'string', minLength: 1, maxLength: 240, description: '可选：一句话写明测法，如“闭环定并发扫描，每档 60 秒”。' },
        resultMap: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['metric', 'field'],
            properties: {
              metric: { type: 'string', minLength: 1 },
              field: { type: 'string', minLength: 1 },
            },
          },
        },
      },
    },
  },
  {
    name: 'rsi_version',
    method: 'rsi.version',
    description:
      '治理执行成员在选定方向、收到修复请求或收到独立登记请求后提交新版本。改代码提交 git 后传 { change, commit?, config 或 configPath, changes? }；修复不了或方向契约冲突无法满足时传 { cannot } 退回。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        change: { type: 'string', minLength: 1, description: '一句话说明改动内容。' },
        commit: { type: 'string', pattern: '^[a-fA-F0-9]{7,40}$', description: '可选 7–40 位 git 提交号（仅记录代码应用快照，不决定实验谱系父子关系）。' },
        baseVersion: { type: 'string', minLength: 1, description: '可选实验谱系父版本 ID（如 "v22"）；不传时按 RSI 自身谱系推导（延续非淘汰分支，若上一版已标 dead_end 则自动回溯至最近有效祖先）。' },
        config: { type: 'object', additionalProperties: true, description: '版本配置对象。' },
        configPath: { type: 'string', minLength: 1, description: '或者传项目内 JSON 配置文件路径。' },
        cannot: { type: 'string', minLength: 1, description: '修复失败时转交评估成员；非修复版本请求若方向无法满足或契约冲突时退回重新选方向。' },
        dataBlocks: DATA_BLOCKS_SCHEMA,
        changes: { type: 'object', additionalProperties: true, description: '可选结构化变更摘要 { pr?, files?, items? }。' },
        aspects: { type: 'array', items: { type: 'string', enum: ['object', 'observability', 'rubric'] }, minItems: 1, maxItems: 3, description: '可选变更维度声明：object（治理对象）、observability（执行采集/探针/运行链）、rubric（好坏规约/指标门禁）。' },
        role: { type: 'string', enum: ['baseline'], description: '独立基线版本角色，与当前周期对照组无关。' },
        hypothesisId: { type: 'string', description: '可选关联假设 ID；省略时继承当前方向请求的假设。' },
        scenario: { type: 'string', description: '本周期场景 ID（须属于实验规约的场景轴，如有声明）。' },
        tier: { type: 'string', description: '实验规约的层级 ID；未配置规约时沿用 explore/confirm。低级不自动采用，末级对照+新种子确认。' },
        order: { type: 'string', enum: ['grouped', 'interleaved', 'balanced'], description: '可选持久化运行调度顺序：grouped（默认，按组连续跑完 AAAA/BBBB）、interleaved（逐 seed 同序 AB/AB）、balanced（逐 seed 平衡交错配对 AB/BA/AB/BA，第 1、3… 个种子即偶数索引先 control 后 change，第 2、4… 个种子即奇数索引先 change 后 control）。启用多组 interleaved/balanced 时，Host 会从持久化队列向各臂 config.json 注入 pairedPlan: [{ group, seed }, ...]。不传时沿用上一周期的 order。' },
        seeds: { type: 'integer', minimum: 1, maximum: 20, description: '可选覆盖本轮种子/样本批次数（1–20）；进入确认轮自动恢复完整确认种子数。' },
        reservedSeeds: { type: 'array', items: { type: 'integer', minimum: 0 }, maxItems: 20, description: '仅筛选级（未配置阶梯时为 explore）可用：可选登记单次运行内部额外消耗的种子号（仅填附加种子，不得内部重复、不得与历史种子或本轮自动分配种子重叠）；下一周期自动分配新种子时一并避开。' },
        skipControl: { type: 'boolean', description: '仅筛选级（未配置阶梯时为 explore）可用：跳过外层重复 control 组（如 run 内置配对或复用冻结基线），不直接晋级默认版本。' },
      },
    },
  },
  {
    name: 'rsi_conclude',
    method: 'rsi.conclude',
    description:
      '评估成员在本周期全部运行结束后提交结论 { cycle, verdict, findings, options?, comparisons? }。有方案讨论成员时可省略 options。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['cycle', 'verdict', 'findings'],
      properties: {
        cycle: { type: 'integer', minimum: 1 },
        verdict: { type: 'string', enum: ['baseline', 'keep', 'tune', 'rollback', 'sunset', 'insufficient'] },
        disposition: { type: 'string', enum: ['advance', 'dead_end'], description: '可选路线处置标注：advance（继续沿此分支推进）或 dead_end（明确死胡同/已淘汰分支，不影响 verdict 与夜间策略状态机）。' },
        tag: { type: 'string', minLength: 1, maxLength: 32, description: '可选短标签（≤32字，用于谱系卡片快速识别，如 "融合精度差 0.038 拦截"）。' },
        findings: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', minLength: 1 },
          description: '逐条评估发现。',
        },
        dataBlocks: DATA_BLOCKS_SCHEMA,
        rejectionReason: REJECTION_REASON,
        options: { type: 'array', minItems: 1, items: OPTION_SCHEMA },
        comparisons: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: '可选对照展示（图片/视频/文本）数组。',
        },
        candidate: {
          type: 'object',
          additionalProperties: false,
          required: ['group'],
          properties: {
            group: { type: 'string', minLength: 1, description: '要推选为候选的胜出组 ID。' },
            questionId: { type: 'string', minLength: 1, description: '多问题周期中对应的本轮问题 ID。' },
            reference: { type: 'string', minLength: 1, description: '对应的同周期参照组 ID。' },
          },
          description: '多问题/多负载周期存在多个胜出证据时，显式指明要推选哪一条证据作为候选。',
        },
      },
    },
  },
  {
    name: 'rsi_propose',
    method: 'rsi.propose',
    description: '方案讨论成员收到周期结论后调用，提交下一轮改进方向 { cycle, options }。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['cycle', 'options'],
      properties: {
        cycle: { type: 'integer', minimum: 1 },
        dataBlocks: DATA_BLOCKS_SCHEMA,
        options: { type: 'array', minItems: 1, items: OPTION_SCHEMA },
      },
    },
  },
  {
    name: 'rsi_status',
    method: 'rsi.status',
    description:
      '纯只读查询评估项的真实状态与数据（零副作用、不受回合轮次限制）。在评估项线程内传 {} 查当前评估项；跨线程可传 { objectiveId, cycle? }，不传 objectiveId 则列出当前 owner 下全部真实评估项。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        objectiveId: { type: 'string', minLength: 1, description: '可选评估项 ID（跨线程查询时传入）。' },
        cycle: { type: 'integer', minimum: 1, description: '可选查看指定周期号的运行/结论详情；省略则返回最新周期。' },
        scope: { type: 'string', enum: ['brief', 'full'], description: '可选返回粒度：brief（精简摘要，默认近 12 个版本）或 full（完整详情，默认）。' },
        sinceVersion: { type: 'string', minLength: 1, description: '可选增量查询：仅返回该版本 ID 之后的新增版本。' },
        versionsLimit: { type: 'integer', minimum: 1, description: '可选限制返回最近 N 个版本（同时返回 versionsTotal）。' },
      },
    },
  },
  {
    name: 'rsi_operate',
    method: 'rsi.operate',
    description:
      '受托管理操作工具：仅当评估项的委托负责人（policy.manager）被主人指定为当前成员时可用。支持独立发起候选登记（requestVersion）、代为采纳方向（expDecide）、直接晋升候选/已验证版本为默认版本（promote）、开启/关闭每轮前绑定 cycleVars 门禁（requireCycleVars）、确认准备项（prepConfirm）、重做步骤（initStepRefresh/initRetry）、切换步骤成员（stepMember）、暂停/恢复/开始/重试（life）、以外部回执确认已停止运行的远端作业清理（confirmCleanup，须暂停并提供 n/runId/jobId/note）、中止当前周期并清理执行器（abortCycle，reason 必填，note 可选且最多240字）、在正式运行前跳过组（skipGroup）、准备带同周期对照和新种子的补跑计划（rerunSkipped）、手动跑一轮（runCycle）、设置单轮一次性运行时参数覆盖（cycleVars）、校准谱系标注（lineageFix）以及重新触发阶段（evalAgain/discussAgain/versionAgain）；不可修改委托负责人或停机/删除策略。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: {
          type: 'string',
          enum: ['slots', 'slotsAA', 'governPreparation', 'expDecide', 'prepConfirm', 'initStepRefresh', 'initRetry', 'stepMember', 'life', 'runCycle', 'submitGroups', 'appendGroups', 'evalAgain', 'discussAgain', 'versionAgain', 'requestVersion', 'lineageFix', 'cycleVars', 'promote', 'requireCycleVars', 'abortCycle', 'hypothesis', 'confirmCleanup', 'brief', 'baselineRole', 'refreshHypotheses', 'skipGroup', 'rerunSkipped'],
          description: '要执行的受托管理操作。',
        },
        objectiveId: { type: 'string', minLength: 1, description: '可选评估项 ID（跨线程代操作时传入）。' },
        n: { type: 'integer', minimum: 1, description: '周期号（governPreparation / expDecide / confirmCleanup / skipGroup / rerunSkipped 必填，appendGroups / evalAgain / discussAgain 可选）。' },
        groups: {
          type: 'array',
          minItems: 1,
          description: 'submitGroups / appendGroups 必填：实验组列表。每组可声明 { id, label?, version?, vars?, arm?, comparison?, method?, role?, slots?, control?, confirm?, reuse?: { cycle, group } }；至少一组实际运行（非 reuse）。',
          items: { type: 'object', additionalProperties: true },
        },
        seeds: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 0 }, description: 'submitGroups 可选显式种子列表（设置 explicitSeeds=true）。' },
        seedCount: { type: 'integer', minimum: 1, maximum: 20, description: 'submitGroups 可选自动生成新种子的数量（1–20）。' },
        order: { type: 'string', enum: ['grouped', 'interleaved', 'balanced'], description: 'submitGroups 可选运行顺序。' },
        tier: { type: 'string', minLength: 1, description: 'submitGroups 可选层级 ID。' },
        scenario: { type: 'string', description: 'submitGroups 可选场景 ID。' },
        hypothesisIds: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'submitGroups 可选关联假设 ID 列表。' },
        comparison: { type: ['object', 'null'], additionalProperties: true, description: 'submitGroups 可选周期级负载标签 { dataset?, spec? }。' },
        questions: {
          type: 'array',
          maxItems: 16,
          description: 'submitGroups 可选本轮问题列表 [{ id?, label?, key, reference }]：按问题比较 version 或执行器变量（测试集/spec/负载变量/测法/备注永不作比较项）。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key', 'reference'],
            properties: {
              id: { type: 'string', minLength: 1, maxLength: 64 },
              label: { type: 'string', minLength: 1, maxLength: 200 },
              key: { type: 'string', minLength: 1, maxLength: 64 },
              reference: {},
            },
          },
        },
        questionId: { type: 'string', minLength: 1, maxLength: 64, description: 'promote 多问题周期手动采用时可选指定对应的问题 ID。' },
        quick: { type: ['object', 'null'], additionalProperties: true, description: 'submitGroups 可选快测配置 { vars, timeoutSec } 或 null 清除。' },
        slotsAA: { type: 'string', enum: ['solo', 'parallel'], description: 'submitGroups 可选 A/A 标定模式。' },
        reservedSeeds: { type: 'array', items: { type: 'integer', minimum: 0 }, maxItems: 20, description: 'submitGroups 筛选级可选附加保留种子。' },
        skipControl: { type: 'boolean', description: 'submitGroups 筛选级可选跳过自动对照组。' },
        cycleVars: { type: ['object', 'null'], description: 'submitGroups 可选本次一次性运行时参数覆盖。' },
        dataBlocks: DATA_BLOCKS_SCHEMA,
        start: { type: 'boolean', description: 'submitGroups 默认 true（一次调用直接开跑）；传 false 仅暂存到 upcoming。' },
        supplementary: { type: 'boolean', description: 'submitGroups 显式标记补充周期（存在待评估/待讨论/未决定周期时自动生效）。' },
        startSupplementary: { type: 'boolean', description: 'appendGroups 可选：若目标周期收尾先落地，在同一调用内直接用这些组开启补充周期。' },
        idempotencyKey: { type: 'string', minLength: 1, maxLength: 128, description: 'submitGroups / appendGroups 可选幂等键，重复提交不重复建周期或运行。' },
        runId: { type: 'string', minLength: 1, description: 'confirmCleanup 必填：已停止运行的精确 run ID。' },
        jobId: { type: 'string', minLength: 1, description: 'confirmCleanup 必填：已在外部确认结束/清理的原 jobId，必须与状态一致。' },
        pick: { type: 'string', enum: ['direction', 'same', 'info', 'addVar', 'metric', 'goal'], description: 'expDecide 的决策类型。' },
        directionId: { type: 'string', minLength: 1, description: 'expDecide pick="direction" 时的方向 ID。' },
        note: { type: 'string', description: 'expDecide（info/addVar/metric/goal 必填）或 promote（非候选 proposed 版本必填晋升依据，最多 240 字）/ abortCycle（可选，最多 240 字）、hypothesis（最多 2000 字）的说明；requestVersion 必填登记依据，confirmCleanup 必填清理回执或核查依据，1–240 字。' },
        version: { type: 'string', minLength: 1, description: 'promote 要晋升为当前默认版本的版本号（省略时默认晋升当前 candidate）。' },
        cycle: { type: 'integer', minimum: 1, description: 'promote 手动采用的实测周期；省略时取该版本最近一轮。' },
        slots: { type: ['object', 'null'], description: 'slots：资源池 {key, pool, formal?, machine?}，key 是写入运行 config 的键，pool 列出可用卡号；null 清除。A/A 记录由 slotsAA 计算，不能直接提交。' },
        soloCycle: { type: 'integer', minimum: 1, description: 'slotsAA：以 slotsAA: "solo" 跑完的单卡对照周期号。' },
        parallelCycle: { type: 'integer', minimum: 1, description: 'slotsAA：以 slotsAA: "parallel" 跑完、占满资源池的并发周期号。' },
        kind: { type: 'string', enum: ['execution', 'code'], description: 'governPreparation：执行脚手架修复或需要新版本的业务代码改动。须同时提供本周期号与 note。' },
        group: { type: 'string', minLength: 1, description: 'skipGroup 必填的目标组 ID；或 promote 手动采用的实测组 ID；只有唯一候选组时可省略。采用后派生带该组变量的新默认版本。' },
        brief: BRIEF_SCHEMA,
        role: { enum: ['baseline', null], description: 'baselineRole：将已有版本设为基线或清除标记。' },
        ...HYPOTHESIS_FIELDS,
        hypothesisId: { type: 'string', description: 'hypothesis 编辑/搁置已有假设时传入；新建时省略。' },
        title: { type: 'string', minLength: 1, maxLength: 240, description: 'hypothesis 的可验证问题或 requestVersion 的登记标题。' },
        baseVersion: { type: 'string', minLength: 1, description: 'requestVersion 必填：已存在的谱系父版本。' },
        archived: { type: 'boolean', description: 'hypothesis 搁置或恢复。' },
        scenarios: { type: 'array', items: { type: 'string' } },
        budget: { type: ['object','null'], additionalProperties: false, properties: { cards: { type: 'number', minimum: 0 }, minutes: { type: 'number', minimum: 0 }, cardHours: { type: 'number', minimum: 0 } } },
        reason: { type: 'string', description: 'skipGroup：跳过理由，1–240 字。abortCycle：budget / env / eliminated / manual。' },
        enabled: { type: 'boolean', description: 'requireCycleVars 开关：true 启用每轮前须绑定非空 cycleVars 门禁（未绑定时不自动启动新周期），false 关闭。' },
        itemId: { type: 'string', minLength: 1, description: 'prepConfirm 确认单个待确认条目 ID。' },
        section: { type: 'string', minLength: 1, description: 'prepConfirm 批量确认某步全部待确认项，或作为步骤编号/名称。' },
        k: { type: 'string', minLength: 1, description: 'initStepRefresh / initRetry / stepMember 的步骤名或编号（1–7 / goal/scope/run/rules/design/feedback/baseline）。' },
        catId: { type: 'string', minLength: 1, description: 'stepMember 要切换的目标成员 catId。' },
        action: { type: 'string', enum: ['start', 'pause', 'resume', 'retry'], description: 'life 生命周期动作。' },
        force: { type: 'boolean', description: 'initRetry 强制重新叫醒。' },
        patches: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          description: 'lineageFix 谱系校准列表：每项 { version, parent?, aspects?, disposition?, tag? }。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['version'],
            properties: {
              version: { type: 'string', minLength: 1 },
              parent: { type: ['string', 'null'] },
              aspects: { type: ['array', 'null'], items: { type: 'string', enum: ['object', 'observability', 'rubric'] } },
              disposition: { type: ['string', 'null'], enum: ['advance', 'dead_end', null] },
              tag: { type: ['string', 'null'], maxLength: 32 },
            },
          },
        },
        annotatedBy: { type: 'string', minLength: 1, maxLength: 48, description: 'lineageFix 可选标注来源名（如 "墨墨（回填）"）。' },
        vars: { type: ['object', 'null'], description: 'cycleVars 单轮一次性运行时参数覆盖（须在登记新版本之后、恢复/开跑之前设置，因 rsi_version 会重建 upcoming 并丢弃此前设置；并入下一周期 config.json 顶层，启动该周期后自动清空，传 null 清空；禁止覆盖 seed/tier/reservedSeeds/pairedPlan，且多组对比时禁止覆盖组间取值不同的处理变量）。' },
      },
    },
  },
  {
    name: 'rsi_explore',
    method: 'rsi.explore',
    description:
      '登记探索记录：十秒级探针、临时原型、快速证伪，或对话里已跑出的结果（外部导入）。一次调用一条，不走执行器、不开周期、不升版本、无需确认，评估项暂停时也可登记。读数一律标「探索读数，未经 RSI 测量」，永不进入差值、胜负、候选、晋升或采用，也不能在结论、讨论、报告里引用；正式结论只引用周期读数。op=record 新建（必填 title/change/outcome）；get 按 id 读回完整记录（读数、链接、关联、修订历史；只读，不写入）；revise 按 id 只改传入的字段；void 按 id 作废（必填 reason，作废后不能再改，记录不删除）；link 按 id 关联用来正式验证它的周期与组（只表示关联，不代表已验证）。评估项成员都可登记；修改、作废、关联限作者或委托负责人。文本不可含控制字符（制表符与换行除外）。线程内可省略 objectiveId，跨线程传完整 ID。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['record', 'revise', 'void', 'link', 'get'], description: 'record 新建；revise 修改；void 作废；link 关联验证周期与组；get 按 id 读回完整记录（只读，不写入）。' },
        objectiveId: { type: 'string', minLength: 1, description: '可选评估项 ID（跨线程时传入完整 ID）。' },
        id: { type: 'string', minLength: 1, description: 'revise / void / link / get 的记录 ID（record 返回的 exploration.id，或 rsi_status 的 explorations[].id）。' },
        title: { type: 'string', minLength: 1, maxLength: 120, description: '一句话标题。' },
        change: { type: 'string', minLength: 1, maxLength: 400, description: '改了什么，一句话；提交或分支放进 links。' },
        method: { type: 'string', maxLength: 400, description: '可选：怎么测的。' },
        observations: {
          type: 'array', maxItems: 20, description: '可选读数，每项写标签、数值、单位（单位可省略）。只作展示，未经 RSI 测量。',
          items: { type: 'object', additionalProperties: false, required: ['label', 'value'], properties: {
            label: { type: 'string', minLength: 1, maxLength: 60 }, value: { type: 'number' }, unit: { type: 'string', maxLength: 20 },
          } },
        },
        outcome: { type: 'string', enum: ['falsified', 'promising', 'needs_validation'], description: '结论：falsified 证伪 / promising 有希望 / needs_validation 待正式验证。' },
        summary: { type: 'string', maxLength: 1000, description: '可选说明。' },
        links: {
          type: 'array', maxItems: 20, description: '可选证据链接（提交、分支、制品包、报告、制品），只收 HTTPS。',
          items: { type: 'object', additionalProperties: false, required: ['kind', 'title', 'url'], properties: {
            kind: { type: 'string', enum: ['commit', 'branch', 'package', 'report', 'artifact'] },
            title: { type: 'string', minLength: 1, maxLength: 120 }, url: { type: 'string', pattern: '^https://', maxLength: 2048 },
          } },
        },
        hypothesisId: { type: ['string', 'null'], description: '可选关联假设 ID；revise 传 null 取消关联。' },
        reason: { type: 'string', minLength: 1, maxLength: 400, description: 'void 必填：作废原因。' },
        validationRefs: {
          type: 'array', minItems: 1, description: 'link 必填（record 可选）：用来正式验证这条探索的周期号与该周期计划里的组 ID；只表示关联，页面按该组运行记录显示排队中、运行中、已完成等状态。',
          items: { type: 'object', additionalProperties: false, required: ['cycle', 'groupId'], properties: {
            cycle: { type: 'integer', minimum: 1 }, groupId: { type: 'string', minLength: 1 },
          } },
        },
      },
    },
  },
  EXPORT_TOOL,
];

const TOOL_BY_NAME = new Map<string, RsiMcpToolDef>();
for (const tool of RSI_MCP_TOOLS) {
  TOOL_BY_NAME.set(tool.name, tool);
  TOOL_BY_NAME.set(tool.method, tool);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

export function createRsiMcpServer(client: RsiMcpActionClient) {
  let activeTransport: McpTransport | undefined;
  let closed = false;

  async function reply(transport: McpTransport, id: unknown, payload: { result?: unknown; error?: { code: number; message: string } }) {
    if (id === undefined || closed) return;
    await transport.send(
      payload.error
        ? { jsonrpc: '2.0', id, error: payload.error }
        : { jsonrpc: '2.0', id, result: payload.result },
    );
  }

  async function handleMessage(transport: McpTransport, raw: unknown) {
    if (!isRecord(raw) || typeof raw.method !== 'string') return;
    const id = raw.id;
    const params = isRecord(raw.params) ? raw.params : {};
    const method = raw.method;

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) return;

    if (method === 'initialize') {
      const protocolVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
        ? params.protocolVersion
        : '2024-11-05';
      await reply(transport, id, {
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'official-rsi', version: RSI_MCP_VERSION },
        },
      });
      return;
    }

    if (method === 'ping') {
      await reply(transport, id, { result: {} });
      return;
    }

    if (method === 'tools/list') {
      await reply(transport, id, {
        result: {
          tools: RSI_MCP_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        },
      });
      return;
    }

    if (method === 'tools/call') {
      const name = typeof params.name === 'string' ? params.name : '';
      const tool = TOOL_BY_NAME.get(name);
      if (!tool) {
        await reply(transport, id, { error: { code: -32601, message: `Unknown RSI tool: ${name}` } });
        return;
      }
      const args = isRecord(params.arguments) ? params.arguments : {};
      try {
        const res = await client.invoke(tool.method, args, params._meta !== undefined ? { _meta: params._meta } : undefined);
        const hasError = isRecord(res) && typeof res.error === 'string';
        await reply(transport, id, {
          result: {
            content: [{ type: 'text', text: JSON.stringify(res) }],
            ...(hasError ? { isError: true } : {}),
          },
        });
      } catch (err) {
        await reply(transport, id, {
          result: {
            isError: true,
            content: [{ type: 'text', text: err instanceof Error ? err.message : 'RSI tool call failed' }],
          },
        });
      }
      return;
    }

    await reply(transport, id, { error: { code: -32601, message: `Method not found: ${method}` } });
  }

  return {
    async connect(transport: McpTransport): Promise<void> {
      closed = false;
      activeTransport = transport;
      transport.onmessage = (message: unknown) => {
        void handleMessage(transport, message).catch((err) => {
          transport.onerror?.(err instanceof Error ? err : new Error(String(err)));
        });
      };
      if (typeof transport.start === 'function') await transport.start();
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const t = activeTransport;
      activeTransport = undefined;
      if (t && typeof t.close === 'function') await t.close();
    },
  };
}
