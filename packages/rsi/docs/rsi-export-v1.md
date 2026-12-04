# `rsi_export` v1

本契约定义 `official.rsi` 的只读导出。S6 的结构化投影是导出的数据来源，Lab 桥接负责目标映射和展示。本文与 [响应白名单](rsi-export-v1.schema.json) 一起使用。[样例](rsi-export-v1.example.json) 是四次独立调用的合成响应，依次为探索登记、采用时生成新版本的正式周期归档、同周期重评、从 `sinceRevision: 40` 起拉取的增量索引。

## 调用和授权

调用传入完整评估项 ID 和恰好一个选择器：

- `rsi_export({ schemaVersion: 1, objectiveId, cycle })` 读取指定周期。
- `rsi_export({ schemaVersion: 1, objectiveId, explorationId })` 读取一条探索记录。
- `rsi_export({ schemaVersion: 1, objectiveId, index: { sinceRevision? } })` 读取变更索引，省略 `sinceRevision` 时返回完整索引。

定时桥接使用插件随 S6 提供的 Streamable HTTP MCP 入口 `POST /api/plugins/official.rsi/rsi/export-mcp`。插件通过带 `verificationSecretRef` 的 POST webhook 声明该入口，Host 转发请求，插件校验凭据。入口提供 MCP 握手、发现及唯一工具 `rsi_export`。插件从 `X-RSI-Export-Token` 请求头验证导出凭据，再按授权记录中的 owner 命名空间读取一致快照。Host 转发时会剥离 `Authorization`，凭据只从专用请求头读取。

- 入口采用无会话的 MCP。带请求 ID 的调用返回一个 `application/json` JSON-RPC 响应，成功接收通知返回空响应。响应不得带 `Mcp-Session-Id`，Host 会拒绝带有该头的整条响应。
- 匿名 webhook 的调用时限为 30 秒，完整响应体上限为 1 MiB（1,048,576 字节）。S6 定案前，用隔离副本中最大的 A2 周期按实际白名单投影和 JSON-RPC 封装测量 UTF-8 响应体积与处理耗时，包括全部组、跑次和原始曲线。若整周期存在超限风险，先约定按组分页并同步更新桥接和 Lab 的接收方式，整周期完整处理后才推进检查点。
- 导出凭据由插件 owner 按单个完整评估项 ID 签发。授权记录绑定 owner 命名空间、评估项 ID、到期时间与吊销状态。每次请求均校验凭据有效性，每次读取还须核对调用参数中的 `objectiveId` 与授权一致。owner 命名空间以授权记录为准。轮换或吊销即时限制旧凭据。
- 通过 Host 已认证工具调用时，从调用身份获取 owner 和调用方，每次读取核对 owner 身份或该评估项的明确导出授权。成员调用上下文里的 owner ID 用于选存储命名空间。所在会话、管理委托、现有 `rsi_status` 可读权限各自独立于导出授权。
- 缺少或混用选择器、请求其它版本、提供非法 `sinceRevision` 或未知字段返回 400。未认证、授权缺失或失效返回 403。通过授权后找不到评估项或指定记录返回 404。每次调用只返回指定评估项的数据。
- `sourceId` 是由发布方分配并持久保存的来源命名空间，热装前后沿用。`sourceRevision` 取读取快照的 RSI 已提交根状态序号（当前为分片根的 `seq`），比较范围为同一 `sourceId + objectiveId`。Host 存储 CAS 自己的版本号只用于并发控制。若迁移无法保全序号单调性，须显式迁移桥接检查点，或启用新的来源命名空间。
- 白名单递归应用。名称、说明、链接和标签使用明确可发布的值。指标键来自量尺对外定义。标签仅投影已批准的科学条件，链接只收录已批准的 HTTPS 证据与提交链接。缺少可发布值时省略可选字段，必填字段则用其契约中的空值或稳定显示名。按字段构造响应，调用对象和存储记录均不透传。本机路径、执行命令、租约参数、原始日志、凭据、远端作业 ID 和内部附件位置留在本地。

### 设置单个评估项的授权

评估项所属 owner 通过 Host 已认证的 `POST /api/plugins/official.rsi/rsi/act` 签发。

```json
{
  "op": "exportAuthorize",
  "objectiveId": "obj-00000000-0000-0000-0000-000000000000",
  "expiresAt": 1800000000000,
  "catIds": ["reader-cat-id"],
  "publicText": ["实验基线", "https://git.example/project/commit/9e991e2"],
  "publicLabels": ["instances", "dataset"]
}
```

- `expiresAt` 为未来一年内的 Unix 毫秒时间戳。再次签发会轮换凭据及权限，保留 `sourceId`。响应只在签发时返回 `token`，桥接将其作为 `X-RSI-Export-Token` 保存。用同一接口传 `{"op":"exportRevoke","objectiveId":"…"}` 同时吊销桥接凭据和成员导出权限。
- `catIds` 可省略。它仅授予指定 Host 调用身份读取该评估项导出的权限。签发后，owner 也可通过已认证的 `GET /api/plugins/official.rsi/rsi/view?view=export&schemaVersion=1&objectiveId=…&cycle=1` 读取同一白名单；另两个选择器使用 `explorationId` 或 JSON 编码的 `index`。
- `publicText` 为逐项核准的原始字符串（整值匹配，默认空），`publicLabels` 为准许公开的科学条件键（默认空）。字符串标签须同时通过两项核准。未获准的说明留空，组名回落到组号或计划顺序，分类轴值使用稳定匿名键。资源键始终剔除。证据 URL 须为已批准的 HTTPS，带凭据或查询参数的链接拒收，可保留源码行号锚点。
- 从 A2 的只读隔离副本实测，43 个周期中最大的完整 JSON-RPC 响应为 C13 的 36,306 字节。v1 在这个规模下保持整轮导出；如果未来响应超过 Host 上限，入口返回 413，桥接保留原检查点。

## 变更索引

- 索引响应保留共同的版本、来源、评估项与快照序号，并在 `index` 下返回 `cycles: [{ cycle, revision }]`、`explorations: [{ explorationId, revision }]` 和 `adoptionSequence`。采用序号是同一快照中、该授权能从可导出来源周期实际取得的最高采用序号。缺少可导出的来源周期、来源组或采用事件时，该事件从最高值计算中排除。这个值取自该授权下的完整可导出范围，与本次 `sinceRevision` 过滤无关。没有可导出采用事件时为 0。两类数组为当前可导出记录的坐标，每条坐标至多出现一次。
- `revision` 是该记录的可导出内容最后变更并提交时的根状态序号。新登记、旧周期补测与重评、报告落地、历史组采用、探索修订与作废等均须更新相应记录的索引项。在同一次成功的根状态 CAS 中提交内容和索引，重试基于重新读取的根状态。索引启用时，将已有记录在首次启用索引的提交中登记。
- `sinceRevision` 是非负安全整数。传入后仅返回满足 `sinceRevision < revision <= sourceRevision` 的记录，过滤后的空数组照常返回该快照的 `sourceRevision` 与 `adoptionSequence`。索引是当前快照的变更清单，同一记录在两个检查点之间多次修改只返回最新坐标。检查点超出当前快照序号时返回 409，桥接须核对来源并重建检查点。

## 字段与来源

| 区块 | 字段和语义 |
| --- | --- |
| `facts` 正式周期 | 周期号、阶段、层级、时间、冻结的量尺定义、已登记的问题和组。组带 `groupId`、实验组号 `armNo`、版本、可发布条件、状态、跑次或引用出处。跑次带 `runId`、seed、状态、时间、实测标量和原始曲线。按计划顺序输出组；A/A 两组可共享 `armNo`，仍各有自己的 `groupId`。 |
| `facts` 探索登记 | `explorationId` 为稳定键，`explorationNo` 用于显示「探索 N」。未绑定假设时 `hypothesisId` 为 `null`。导出时间、可发布标题、改动、说明、状态、探索结论和证据链接。可选 `method` 为可发布的测法描述，可选 `observations` 只在探索详情展示。`evidenceClass: exploratory` 对应「未经 RSI 测量」。包括旧结果的展示性导入。 |
| `assessment` 最新判定 | S6 投影的判据版本、当前交付判据和修订、同点关键读数（有效次数、均值、SD）、所用跑次和测点、护栏及分组比较。问题比较只输出 S5 已给出的结果，缺失时保持空数组。每个比较都有来源组、参照组、指标、差值及证据类型。`cross_cycle_reference` 仅供展示，`not_comparable` 的差值为 `null`。 |
| `report` 当时的报告 | 周期原报告的时间、结论、摘要，以及报告当时的评估快照。仅在有原始快照时填充 `assessmentAtReport`，缺失用 `null`。历史时间缺失用 `null`。重评以当前 `assessment` 另行呈现。现有整轮重评路径会改写报告，接入前需要冻结原报告以兑现此契约。 |
| `adoptionDecisions` 采用决定 | 已提交的采用事件。每条有稳定事件 ID、评估项内递增序号、时间、采用方式、来源组 ID、采用版本、采用版本的父版本和原默认版本。`adoptedVersionParentId` 取采用时插件版本记录的 `version.parent`，没有父版本或历史父版本未知时用 `null`。采用可以生成新版本，来源组继续保留实际测试时的版本。只有采用事务实际切换默认版本才产生。手动采用历史组时，事件随其证据来源周期导出。旧记录缺明确采用事件或来源时返回空数组。 |

量尺键和值、曲线轴、护栏与读数的单位取冻结定义。`armNo` 走 `armOf`，历史组号尚未确认时用 `null`。组行主键是 `(objectiveId, cycle, groupId)`，跨来源镜像加 `sourceId`。跑次在组行之下以 `runId` 寻址。引用组保留同评估项的来源周期和组，`runs` 为空。对展示性探索，`assessment` 和 `report` 为 `null`，`adoptionDecisions` 为空数组。

探索记录作废后仍以原 `explorationId` 同步，远端更新为 `state: voided`。本地保留修订历史，导出当前有效内容和状态。`validationRefs` 只关联同评估项后来用于验证的周期和组，实际判断取这些正式周期的记录。

最新交付判据使用 S4 的版本与修订号。逐种子读数里的轴值与各个指标都取自同一个实测点。缺测用状态和缺测点，空汇总为 `n: 0, mean: null, sd: null`，单次读数的 SD 为 `null`。正式采集、重评和采用分别保留其发生时的记录。运行中也可导出已落盘读数。

## Lab 消费规则

1. 桥接按 `sourceId + objectiveId` 绑定 Lab 目标。首次拉完整索引，此后用上次处理完成的索引快照序号作 `sinceRevision`。详情只需到达索引为该记录返回的 `revision`，读取期间允许详情变得更新。应用本批详情与其中的采用事件后，才将检查点推进到**本批索引**的 `sourceRevision`。这样拉取期间产生的未列项仍会出现在下次索引。失败从原检查点重试。
2. 周期记录按组行键更新，逐 seed 明细按跑次键更新，探索按 `explorationId` 更新。按记录坐标记同步版本。旧详情 `sourceRevision` 丢弃，相同版本重试收敛到同一份投影。部分读数或引用保留状态和出处。
3. 快照更新和采用应用各自记回执。版本榜位仅消费采用事件，幂等键为 `sourceId + objectiveId + decisionId`，按 `sequence` 防止旧决定覆盖新决定。索引的 `adoptionSequence` 表示可取得的采用进度，应用榜位和谱系以事件中的采用版本、父版本和来源组为准。只读导出复用已存的证据和事件。实现时在自动确认与人工采用的提交事务中保存采用事件及序号。
4. Lab 共享投影可以发布已授权的读数和曲线，比较与胜负依照插件投影。探索只进探索详情。部署自动桥接前，隔离 Lab 应验证重复同步保留跑次 ID 和证据链接，重评只更新当前判定，原报告和已采用版本可继续回看。

映射到现有 `lab_sync_rsi_cycle` 时，用绑定的目标 slug、`facts.cycle`、组 `name` 和 `armNo` 对应 `objectiveSlug`、`rsiCycleNo`、`groupName` 和 `rsiGroupNo`。稳定组行键、跑次键和当前判定修订需要 Lab 持久化接收。把周期快照与更新版本榜位的写入分开，避免旧周期重推触发版本状态更新。
