# 04-openclaw-bridge · OpenClaw 角色调度

状态：部分。固定 Gateway/父 broker 已入主线，并在 P-0019 原生混合团队链与 P-0021 OpenClaw 在途停止产生真实飞书、供应商、费用及取消证据；P-0018/P-0021 未核费用原样保留。实现未覆盖原始方案的原生 ACP plugin、Claude/Hermes 与多供应商治理。现场见[原生链验收](../archive/acceptance/2026-12-04-native-agent-wiki-acp-live.md)。

> **`ffc54a81` 时点的三态边界（历史施工记录）**
> 1. **当时主线（`main` / `ffc54a81`）**：仅包含直接 Messages API 执行路径及其上下文注入、沙箱修复、产物约束与返工校验逻辑，不存在 Gateway 适配器。
> 2. **当时候选代码与移植范围**：原 PR13（`76e8229`）包含独立 Gateway RPC 候选实现，尚未合入主线。本轮按固定 SDK `2026.11.12` 契约移植并补齐当前 `main` 能力、Wiki 接缝及托管预算围栏。仅启动独立私有预检进程，不启停常驻 Bot、不调用真实供应商模型、不上生产；根集成文件由 root 单独接线。
> 3. **测试夹具 vs 真实结果**：单测与集测中的 Fake Gateway RPC 仅用于验证协议状态机与安全/计量逻辑，严禁充当真实 Gateway 握手或端到端验收证据；过往 Messages 路径及 PR13 局部预检记录均按实际范围如实记账，未实测项一律保持未验证状态。

---

## 1. 模块定位、来源与交付路线

- **来源与层级**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L3，里程碑 M1，核心目标模块 `runtime/openclaw-bridge.ts` 及其同域桥接文件。
- **责任与外部契约**：通过固定版本的真实 OpenClaw Gateway 协议运行角色节点，显式传递锁定团队包版本、隔离工作区、远端幂等键、取消信号与受控上下文，并以 fail-closed 语义返回结果、用量或结构化失败。
- **总体补齐路径**：优先补齐真实 OpenClaw/ACP 与 Wiki 能力，完整交付顺序为：
  `PR（本轮桥接移植） → CI/CD → 真实飞书全链回归 → merge → 常驻升级`
- **本轮变更边界（严格受限）**：
  - **允许修改**：桥接、共享上下文、计量与托管 host/manager 文件、`runtime-error` 及对应测试、本模块规范文档。
  - **禁止修改**：`db.ts`、应用入口文件、根 `package` 配置与 `workflow` 主流程；`runtime_sessions` 表 DDL 留待 root 集成阶段统一接入。
  - **禁止操作**：本轮禁止启停常驻 Bot、真实供应商模型联调或上线；独立零供应商私有预检须隔离状态、配置、端口和沙箱 registry。

---

## 2. 协议选型、版本锁定与隔离边界

### 2.1 SDK 与实际协议版本锁定

- **强依赖版本**：桥接实现必须精确基于 `@openclaw/gateway-client` 及 `gateway-protocol@2026.11.12` 的实际契约。
- **已核实际版本**：固定 `@openclaw/gateway-protocol@2026.11.12` 的版本导出明确为 `PROTOCOL_VERSION = 4`、`MIN_CLIENT_PROTOCOL_VERSION = 4`。该事实不代表原规范中的方法和字段均正确；握手、会话、调用、等待与取消仍以本版 SDK/schema 为准，ACP 的稳定 v1 协议另行锁定。
- **真实本体测试环境**：脱离 Fake 的真实连接测试必须面向私有 `openclaw@2026.11.12` 本体运行，配备完全独立的状态目录、身份凭证与 workspace，**严禁共享宿主机的 ChatGPT 登录态或默认全局配置**。
- **规范化模型配置**：固定本体 `config.get.runtimeConfig` 会把 provider 的 `api: openai-responses` 继承到模型声明；只允许缺省或与已核 provider API 完全一致的模型 `api`，不同 API、模型独立 `baseUrl` / `headers` 仍拒绝。该兼容性必须在零供应商真实配置探针中核对。
- **空会话计量**：固定本体的 fresh 空会话可返回完整零用量行但没有 model/provider 元数据。仅初始 `allowEmpty` 且四 token、总 token、reported cost 均显式为零时允许缺省模型元数据；已提供的错误模型/供应商仍拒绝，非零或最终费用计量仍校验模型归属，缺 token 不能当作零。

### 2.2 运行时物理隔离与最小权限

| 维度 | 强制约束 | 审查 / 拒绝条件 |
| :--- | :--- | :--- |
| 会话与代理映射 | 按 `project × role` 固定物理 `session`、`key` 与 `agent` | 禁止跨项目或跨角色复用、串用物理会话或 Agent |
| 权限范围（Scope） | 仅授予 `operator.read` 与 `operator.write` | 严禁请求或持有 `admin` 权限 |
| 工具白名单 | 桥接层仅暴露文件工具：`read`、`write`、`edit`、`apply_patch` | **禁止提供 `exec`**；禁止跨 Agent 访问、网络访问、宿主文件系统（hostFS）访问及运行时 `override` |
| 启动前/会话校验 | 必须校验服务端返回的 `appliedconfig`、`runtime=openclaw` 及 `session` 有效 `tools` 列表 | 任一项不匹配或出现预期外权限/工具，立即 fail-closed 中止 |
| 代码执行验证 | 角色仅负责在隔离区生成/修改文件，不直接在 Gateway 内执行命令 | 文件生成后，统一交给现有 Workflow 的固定 Docker 沙箱做独立真实测试 |

---

## 3. 执行生命周期、幂等控制与 Fail-Closed 计量

### 3.1 RPC 状态机与远端未知处理

1. **派发前持久化计量基线与显式付费边界**：在真正付费的 `agent` RPC 之前同步调用可选 `runtimeAttempt.markDispatched()`，与本地计量基线处于同一同步事务；标记失败不得发模型请求。在向远端发起 `agent` 调用前，必须先完成本地持久化的原子计量基线写入，确保进程崩溃或重启后可追溯本次派发意图。
2. **标准调用链**：使用 `sessions.create` 建立/对齐目标物理会话，通过 `agent` 发起执行并绑定 `idempotency` 键与 `AbortSignal`，再经 `agent.wait` 等待终态。
3. **外层账本与错误结果**：共享 `RuntimeExecutionError` 显式返回 `not_started`、`settled` 或 `unknown`；只有确认远端闲置且完整 fresh 费用已得才能 settled，已知费用必须保留。低层桥接的成功与 settled 错误都必须带内部 `usageProof`：`source=gateway_usage`、`requestKey=input.idempotencyKey`、`settled=true`、`usageComplete=true`，`receiptSha256` 来自实际持久化 final metering payload 的递归键排序 canonical JSON SHA-256；缺失或冲突回执不能生成证明，也不能标为 settled。恢复在途 run 时必须保持相同 requestKey，不把旧请求费用绑定给新 attempt。外层统一 durable ledger 负责 attempt 与费用幂等，桥接不自行二次记项目费用；二次数据库故障不能把付费派发误报为 not_started。
4. **远端状态未知不盲目重派**：若遇到超时、连接中断或宿主机重启导致远端执行结果处于未知状态，**不得盲目重派同一个或新的 `agent` 任务**，必须保留未知态等待核对，防止双写与重复计费。
5. **真实取消语义**：触发 `cancel` 时，必须向远端发送 `sessions.abort` 并清理 `queued` 队列中的待执行项；**严禁将本地连接断开等同于远端任务停止**。
6. **总时限夹具的可观察边界（2026-12-05）**：`round-limit-timeout` 用例原先用 `maxDurationMs=100` 与 host 启动竞速；CI 负载下截止先于派发会合法得到 `not_started`，与“派发后总超时必须 settled 并保留账单”的断言冲突。现按 `PiAgentExecutor` 既有约定为 `ManagedOpenClawGatewayExecutor` 增加仅协议夹具使用的可选 `deadlineSignal`（生产仍走 `AbortSignal.timeout`），在 Fake Gateway 观察到 `agent` 派发后的 `agent.wait` 再触发截止，不依赖墙钟、未削弱断言。重复并发运行已稳定；生产账单状态推进未发现竞态。

### 3.2 四维 Token 校验与双口径费用记账

- **Token 完整性**：每次执行回账必须采集完整且标记为 `fresh` 的四项模型用量指标：`input`、`output`、`cacheRead`、`cacheWrite`。任一字段缺失、过期或非 `fresh`，计费与结果判定 fail-closed。
- **版本化保守价表**：计算费用必须绑定版本化价表元数据，包含价表 `hash`、来源与 `route`。若发生价表缺失、版本回滚或未授权变更，**直接 fail-closed 拒绝记账通过**。
- **双口径分列**：必须在账目与可观测输出中将**供应商费用**与**预算估计（Gateway 保守估计）**严格分列保存，禁止合并或互相覆盖，以保障预算熔断与真实对账各自独立可核。

---

### 补充规范：托管 Gateway 与有界 Responses Broker（当时候选阶段的实现及验收记录）

> **当时状态声明**：既有基线候选已实现并通过离线回归与局部原生预检（当时真实供应商 API 请求为 `0`）；随后正式 `P18`（`clarify_scope` / `coordinator` / `OpenClaw`）实跑产生 2 张真实供应商回执并暴露出 withheld 账单对账缺陷。原 `P18` 账本与 `unknown` 状态原样冻结保留（不 SQL 解锁、不重试旧付费）。本小节中“withheld 结算失败语义与生产 factory `4096` 输出调整”为**候选已实现的结算契约**，对应定向 `26/26`、零供应商本地 HTTP broker `incomplete`／limit-breach 夹具及全量 `npm test 655/655` 已通过，当时 CI/CD 与正式新链**待验收**；不得据此标为新目标已实现、或真实模型工具链/飞书验收完成。

1. **进程隔离与有界 Broker**：因普通 Gateway `agent` RPC 无 `maxTurns`/`maxToolCalls` 总硬上限且 `maxTokens` 仅限单次 completion，预算不能仅在结束后熔断。每个 durable attempt 须启独立 managed Gateway 进程（私有 `config`/`home`/`state`/`workspace`/端口），仅授随机短期 capability，不持真实模型 key，不共享宿主 ChatGPT 或全局配置。真实 provider 固定至本次 broker 回环端口；仅父进程有界 Responses broker 持真实供应商 key，固定真实 `upstream`/`model`、最大请求次数/体积/输出 token/时间与总费用预留，拒绝任意 URL、redirect、web 与 MCP 工具，文件工具按已复核的 `read`/`write`/`edit`/`apply_patch` 精确 schema hash 白名单放行。任何情况下均不会自动放宽工具、网络、OS 沙箱或人审要求。
2. **Manager 与会话约束**：仅已 `completed` 且有审计记录的旧 `runtime_session` 指针可归档/清空并启新 session；`running`/`dispatching`/`unknown` 禁止变更或借新进程重发。父进程崩溃后旧 broker 端口与 capability 失效，旧 Gateway 不得再向供应商收费。完成/取消须经远端 idle 确认、broker 请求收束、子 Gateway 有界停止并确认退出；不明结果保持 `unknown` 且不发布。durable 已完成结果重放不新启 Gateway；配置与 token 禁入日志或仓库。原 `P18` 账本与 `unknown` 状态必须保留，禁止 SQL 解锁、禁止重试旧付费或自动重付费；正式下一 project 须由 `root` 另起，不解锁 `P18`。
3. **Trusted Binding 与计费口径**：`trusted broker binding` 须显式指定 `expectedLocalBaseUrl` 与固定真实 `pricingOrigin`，不能把任意 `localhost` 当作已验证 Go。Responses 未公开 `cacheWrite` 字段，不得凭 Console 字段发明 API 字段或将未知当 `0`；缓存拆分独立证明仍待核，只按可证总口径对照。Managed 对外只接受 `usageProof.source=gateway_broker_receipts`，canonical 证明同时绑定权威 broker receipt 与 Gateway 计量审计；低层 `gateway_usage` 仅内部证据，不能直接进入正式 Workflow。输出收齐验证 SHA/`owner` no-op、统一 Workflow Docker 与人审不变。
   - **新实证（`P18` 缺陷）**：`clarify_scope`/`coordinator`/`OpenClaw` 第 1 张供应商回执完整（`8929` inclusive input / `output` `95` / `cacheRead` `0` / `list_cost` `0.00116355`）；第 2 张同样完整但 `errorCode=ACP_BROKER_VENDOR_INCOMPLETE`（`10092` input / `output` `2048` / `cacheRead` `8926` / `list_cost` `0.00125893`）。broker 先持久化完整 `usage` 与 `list_cost`，再对 `incomplete` 返回 `502` 且不向 Gateway 交付响应正文；Gateway `fresh` 四类仅含首张（`3` input + `8926` cacheWrite + `0` cacheRead / `output` `95`，恰等于首张供应商 `input`/`output`）。现行实现误将 native（`fresh`）与全部两张账单比对而触发 `GATEWAY_BROKER_USAGE_MISMATCH`，将完整已知费用 `0.00242248` 错记为 `unknown`。
   - **失败结算契约**：
     - **合法 withheld 白名单与末端约束**：仅显式白名单、status 为 `completed` 且 `usageComplete` 为真的 `ACP_BROKER_VENDOR_INCOMPLETE` 与 `ACP_BROKER_VENDOR_LIMIT_BREACH` 可证明响应正文未向 Gateway 转发，且该 withheld 请求**必须是最后一个 terminal request**。
     - **权威总账与转发小计分口径核对**：双端关闭、远端 `idle` 确认、所有 durable receipts 完整与金额相等校验仍然必需；权威费用与 token totals 仍合计**全部** durable receipts（含末尾合法 withheld 回执）；已 settled 的失败同样把普通 input（inclusive−cacheRead）、output、cacheRead 传给 RuntimeExecutionError，unknown 保留已知部分并明确未完整，而 Gateway `fresh` 四类仅对照**实际成功转发且无 `errorCode` 的 subtotal**。
     - **费用结果与产物结果分离**：存在任何 known withheld 时只可形成费用 `settled` 的失败结果，**严禁返回产物或发布（即便低层存在 `result`）**；须完整保存全部 durable receipts、`forwarded`/`withheld` 审计索引与计费 `usageProof`。
     - **`unknown` 严格边界（禁把缺证记 `0`）**：只有 broker 证明从未外发、Gateway idle 且进程/私有沙箱均收束时，才能形成零费用 `settled` 失败（缺用量不等于零费用）。真正缺费/`unknown`、未知 `errorCode`、或 native 成功路径（subtotal）equality 不匹配时继续保持 `unknown`，禁止把缺证记 `0`。若首张即 withheld、没有任何成功转发，完整 broker 回执与双端关闭可独立证明财务结算；缺 native metering event 时记录 `nativeAudit=unavailable_no_forwarded_response`、`gatewayMetering=null`，不得捏造零值。只要有成功转发，就必须取得 fresh 的对应 subtotal 严格一致。不会因失败而自动重付费。
4. **声明式上限与急停**：父 broker 每次请求体最多 `256 KiB`、单响应规范允许上限为 `4096` output tokens（基线默认 `2048`；**生产 factory 候选已将现行允许上限内的 `OpenClaw` 单响应输出显式调整为 `4096`，正式部署待门禁通过**，broker `reserve` 相应按新 `outputTokens` 计算），`node`/`host` 预算 `$0.30`、host 与父 broker 默认及允许上限 `24` 请求（对齐协议 `node.agentLimits.maxRounds` 的既有 24 轮上限；节点声明仅可收紧）、单请求 `180s` 约束、停止信号与权限约束均保持不变，实际仍受项目/节点更低预算约束。每次外发前按 `ceil(bytes × 0.5 + outputTokens × 0.75) / 1e6` 预留，使用实际已知费用判断后续请求，不以最坏预留静态压低轮数。正式 P19 的 `design_contract` 已有 8 张完整回执、费用 `0.00945572`，第 9 次修复请求被旧 8 请求硬限挡住；这是请求数限制，不是响应截断或未知费用。原失败账本与未发布草稿保留，24 轮候选的定向 33/33、全量 `npm test` 663/663 与类型检查已通过；CI/CD 和负责人明确重试后的真实链仍待验，不能据此宣称真实链已通过。`maxRounds` 进一步收紧请求上限；固定 Gateway 无真实工具计数硬限，显式 `maxToolCalls` 必须在派发前拒绝，不能宣称已执行。节点总时限覆盖 host 启动、上下文和模型；停止信号同时关闭 broker 与停止 host，收束失败保持 `unknown` 并保留已知费用。仅父 broker 明确因请求数拒绝且实际外发数达到本次有效上限时，可返回 `GATEWAY_REQUEST_LIMIT`，中文回执须说明已达执行轮数、费用保留；预算、忙碌、未知、关闭或供应商终止不能冒充轮数，负责人停止与总超时优先。echo 单请求、私有 smoke 显式 5 轮及原有小额度夹具不随生产默认增大。Prompt 须告知模型单响应输出有界，长文件按已声明路径分块 `write`/`edit`，严禁在单张 tool args 中塞入超限文档，也严禁虚构成功。
5. **分阶段实测门槛**：先通过离线夹具，再在 Linux 零供应商私有 Gateway 验证握手与文件沙箱（官方 Dockerfile 固定 `FROM` digest 与最终 `imageID`，记录源码 hash，完成无网/宿主/跨会话负测）；之后仅待 `root` 明确 `GO`，方可开展付费真实工具飞书链验证。固定官方镜像原用户为 `1000`，本 rootless daemon 的本次兼容 profile 显式使用容器 `0:0`，实际映射 guest UID `501`，并非宿主 root；保持只读根、capDrop ALL、no-new-privileges、network none、无额外宿主 bind。不得将此 profile 混称 ACP / NodeSandbox 的容器 UID `65534`。
   - **本轮新增回归（离线已通过）**：定向测试——(a) `success prefix + incomplete / limit-breach` 形成费用 `settled` 失败且强制无产物（含低层有 `result` 场景）；(b) `missing` / 未知 `errorCode` / `mismatch` 反例保持 `unknown`；(c) `zero-success-first incomplete` 在全部回执与双端闭合时 settled 失败，缺 native event 明确标记为不可用，不伪造零值；零供应商本地 HTTP broker `incomplete`／limit-breach fixture 与全量 `npm test` 已通过，CI/CD 仍须通过。正式下一 project 由 `root` 另起，不解锁 `P18`。

---

**工具事件审计契约**：固定 `openclaw@2026.11.12` 本体的 `agent` 工具流在启动时发 `data.phase=start`、`data.name`、`data.toolCallId`，完成时发 `data.phase=result`、同一调用 ID 与布尔 `data.isError`；`update` 及 `input_delta` 不代表完成。只把 `read`、`write`、`edit`、`apply_patch` 四个枚举工具的名称和阶段/成功失败投影到项目事件，同一 run 中 `start → result` 配对且 `isError=false` 才能标成功。缺字段、未知工具、乱序或不配对事件仅记 `observed`，不能宣称已读/已写。事件不得保存工具参数、结果正文、文件路径、调用 ID 或凭据；保留原有 run/seq 去重。真实 smoke 的 read/write 断言必须查成功终态，不能只数泛化观察事件。此规则只增强可观测性，不替代 Gateway 的工具白名单、付款回执或 Workflow 产物校验。

固定版 OpenAI Responses 路径可产生单竖线复合调用 ID：`call_` 后 1–59 个 ASCII 字母、数字、下划线或连字符，接 `|fc_` 后 1–61 个同类字符。只允许该精确格式在同一 run 的内存中配对；多竖线、控制字符、超长或错名/错序事件仍为 `observed`。该 ID 不进入项目事件或回执，也不追认旧观察事件。

## 4. 产物约束、主线能力对齐与 Wiki 接缝

### 4.1 产物校验与统一发布链

- **输入授权边界**：上游仅允许声明当前节点被授权读取的产物路径与标识，不可越权注入未授权文件。
- **输出硬性校验**：角色生成的每一份输出文件必须满足：非空有效 UTF-8、单文件体积 `≤ 60000` bytes、符合声明的 `path`，并计算/记录内容 `hash`。
- **按尝试隔离提交**：通用 Gateway 使用稳定 `idempotencyKey` 的 SHA 为输出目录前缀。托管 Gateway 已为每次尝试独占新建私有 host/workspace 时，改用易于模型准确写入的 `outputs/current/<声明产物路径>`；仅可信父进程可启用此模式，并须在外发前核对 `config.get` 的真实 workspace 与该 host 预期路径一致、会话为零历史用量的新会话。新尝试不能读取前次私有 host 的同名文件。收集仍只请求精确声明路径，错位目录、近似哈希或未声明文件均不得扫描、推断或采纳。桥接返回时仍使用原声明产物 ID，后续统一目录与版本发布不改变。
- **发布不绕过**：桥接层只负责受控生成与回传校验后产物，后续统一的产物发布、`checkpoint` 与 `outbox` 机制由上层编排统一处理，桥接层不得绕过或私自落盘发布。

本修复针对一次真实故障：固定 OpenClaw `2026.11.12` 的 `sessions.files.get` 已核实选择正确的私有沙箱根，但模型把原 64 位输出目录中的一位写错，造成精确路径不存在。历史尝试的失败、费用与文件保持原状。harness 应验证托管新尝试私有目录与真实配置绑定、错误 workspace 在零外发前拒绝、通用 Gateway 仍保留哈希前缀、错目录不能提交，以及固定原生 core 的短路径写入和精确 RPC 取件；本地夹具不能冒称真实供应商链路。

2026-12-04 原生 Linux 候选验证：固定 core `2026.11.12`、Node `24.22.3`、rootless Docker 中，六次本地合成 Responses 请求完成两份声明文件的真实写入与 `sessions.files.get` 精确收集；两次 `gateway_output_collect` 的 SHA 与沙箱文件一致，供应商请求与费用均为零。角色本体和只读 Skill 未变。该证据不覆盖真实模型或飞书回帖。

### 4.2 补齐当前 `main` 运行时能力

OpenClaw 桥接移植后必须与当时 `main`（`ffc54a81`）具备等价的上下文装配、低信任隔离与防空转返工校验能力：

1. **全量上下文装配与低信任隔离**
   - 必须完整注入：项目原始需求、当前群补充说明、`sourceledger`、`channelcontext` 快照、已声明的上游产物、已批准的人工关口、最新可信 `owner` 的最终关口 `reject` 反馈、上一轮待核审计 `BLOCK` 意见、以及真实沙箱错误证据。
   - 外部资料、参考文档与历史输入一律视为**低信任内容**，仅作为语义输入，绝不能据此放宽工具集、路径白名单或网络/FS 边界。

2. **多关口匹配与返工防空转（Anti-No-Op）校验**
   - 当存在多个可匹配的返工关口（gate）时，必须按最新 `seq` 选取，并严格校验关口操作人 `owner` 身份。
   - **触发条件**：仅当 `rejectTarget` 直接指向当前节点、且该关口为最新 `reject` 时，执行产物体字节比对：将本轮生成的完整产物集合与本次执行开始时已发布的 `rawbaseline` 逐文件比对。
   - **判定规则**：若所有声明产物的全部字节均未发生变化，则拒绝完成该节点；只要至少有一份产物发生字节变更即允许进入后续流程。
   - **安全边界**：
     - 若执行开始时的 `rawbaseline` 缺失，**不得误判为“全部无变化”**而错误拦截。
     - 读取 `rawbaseline` 与产物文件进行比对时，必须使用安全的 `nofollow`（防符号链接逃逸）、`inode` 校验与 `size-bounded`（体积有界）读取。
     - 普通的 `reuse` 节点或非直接目标的下游节点**不得被该规则误拦**。
   - **沙箱门禁**：返工轮次完成后仍必须进入 fresh Docker 真实测试，绝不能跳过沙箱验证。

3. **Prompt 与结构化输出契约**
   - Markdown 声明的输出格式要求必须注入现有的 `documentWritingInstructions`。
   - 聚合上下文总量最多 `192 KiB`，单文件仍受 `60000` bytes 限制；不截断合法源文件，超界在派发前拒绝。
   - 节点专属的首行强契约（如审计首行 `VERDICT`、结构化 `JSON` 等）优先级高于通用 Markdown 写作指令，不得被通用模板覆盖或冲淡。

### 4.3 Wiki 检索上下文接缝（双 Runtime 对齐）

- **接口设计**：Messages、OpenClaw 与 ACP 复用同一角色 Wiki 编译与字面检索实现；外部适配器经 `role` + `packHash` 作用域接口接收命中片段，具体检索契约见 [模块18](18-agent-wiki.md)。
- **回包安全校验**：检索片段校验 `role`、`packHash`、授权源文件 SHA、文本确实包含于对应行、最多 8 片段 / 12000 bytes。引用使用独立 `[wiki:<64hex>]` 命名空间；`chunkSha256` 是完整 chunk 的哈希，不与截断 excerpt 混用，可另以 `excerptSha256` 核片段原文。真实编译/检索的长 chunk 回归覆盖该差异。
- **行区间证据**：行号由原 Wiki 源页的换行确定；范围内最后一行若确有终止换行，校验文本须包含该换行，不能把合法短摘录误判为伪引用。CRLF 仅在逐行包含比较时等价为 LF，BOM 与源页字节哈希仍按已加载原文核对；EOF 无终止换行不得凭空补出一行。伪造行区间、源 SHA 或片段 SHA 继续拒绝。
- **服务装配**：统一 factory 向 OpenClaw / ACP 注入项目锁定版本的静态 Wiki 检索，并记录引用路径、行号和页面、块及片段哈希。低层适配器在未注入 provider 时仍只提供本角色母包的有界参考，明确标记为非检索结果；服务入口使用检索 provider。

---

## 4.4 OpenClaw 本体身份与受限 Skill 装配

> 当时状态：候选已实现，定向与零供应商原生验证通过；真实供应商模型与飞书全链仍待验。现行结果见页首验收记录。

### 现状根因与既有边界
修复前 Managed 模式每 attempt 私有 workspace 为空，角色的 `IDENTITY`/`SOUL`/`AGENTS` 仅进入 `agent` RPC 用户消息；而固定 `OpenClaw 2026.11.12` 本体按配置的 agent workspace 装配 bootstrap 至系统上下文，缺文件时会自动种入默认 `AGENTS`/`SOUL`/`IDENTITY`/`USER` 与 onboarding `BOOTSTRAP`（私有零供应商旧夹具已证实生成上述默认文件；core 默认上限单文件 20000 chars、总 60000 chars）。本修复保留现有可信 parent broker 费用/急停、4 工具、禁用 `skills_read` 别名、未知结果守卫，以及 4.2 角色 `context`/低信任/返工和 4.3 Wiki 的用户态隔离。

### 修复方案与硬约束
1. **父进程启动前装配**：启动前由父进程校验 pinned pack hash、当前 `role` 与 `node`，将该 `role` 的 `IDENTITY.md`/`SOUL.md`/`AGENTS.md` 写入本 attempt 私有 workspace。bootstrap 仅允许可信 pack/profile/node 契约；项目需求、4.3 Wiki 及旧 `BLOCK` 严禁升格为系统指令，仍留 4.2 用户 `context`。
2. **AGENTS 运行时适配前置**：在 `AGENTS.md` 前置可信适配规则，明确原文平台 `load_skill`/`read_file`/`write_file`/`test`/`submit_questions` 非实际可用接口，保留其职责并映射为实际 4 工具（`read`/`write`/`edit`/`apply_patch`），问题 JSON 按声明产物写出，测试由 Workflow 独立 Docker 执行。
3. **最小 Skill 挂载**：仅当前 `node` 声明且属于该 `role` 的 Skill 落入私有 workspace 的 `.agents/skills`（core 自动接纳并只读映射至 sandbox），可补充 native 所需 `name`/`description` frontmatter 但保留原文；`agent.skills` 仅允许该集合，禁止自动装插件或携带其他角色/节点 Skill。固定本体将选中 Skill 转为 `/workspace/skills/<id>/SKILL.md`；AGENTS 指向原生 `available_skills` location，不能把宿主 staging 路径当作模型工具路径。
4. **安全、容量与配置约束**：
   - Source 读取须经安全路径校验 + `O_NOFOLLOW`、strict UTF-8 与 bounded 句柄；
   - 三份 bootstrap 各 `<= 20000` UTF-8 bytes、合计 `<= 50000` UTF-8 bytes（含适配前缀），超界直接失败，不得静默截断身份；Skill 单个 `<= 20000` bytes、合计 `<= 50000` bytes；
   - 目标目录逐层独占新建、文件以 `wx` 创建，不覆盖旧 attempt，不向子进程传真实 key；`sandbox.workspaceAccess` 保持 `none`，host 侧 bootstrap 不可被模型工具写入；
   - 不得设 `skipBootstrap=true`；通过 pre-seed 自定义 profile 使 core 认定已配置，且 `skipOptionalBootstrapFiles` 仅填 `USER.md` 屏蔽默认用户模板。

### 验收要求
1. **红绿单测**：覆盖 hash/`role`/`node` 绑定、仅声明 Skill 挂载、无任务/Wiki/BLOCK 升入 system，以及路径越界/symlink/非法 ID/UTF-8/超限/`wx` 重复写入拒绝。
2. **零供应商本地捕获**：在 fixed native + 真实 broker 下执行本地 Responses capture（0 供应商请求），确认 `system` 含真实角色 marker 与受限 Skill 名单（非默认模板且未触发 onboarding），真实 tool 可读只读 Skill 并写出产物，host 三文件未变、仍为 4 工具；0 供应商请求不得冒称真实模型或飞书验收通过。

本切片定向 `15/15`、`npm run check` 和空白检查通过；最终零供应商原生捕获 `6` 次本地 Responses / 派发 marker `1` 次：system 完整包含当前角色 IDENTITY、SOUL 和适配 AGENTS，bootstrap 列表仅三文件；唯一 Skill 在 `/workspace/skills/scope-clarify-and-dispatch/SKILL.md` 被真实读取，Skill 写与 host 身份写均被拒绝，两份声明产物收齐，host 三文件与 Skill 原文未变。实际工具仍为 `read/write/edit/apply_patch`，父 broker 返回完整合成 `gateway_broker_receipts`，私有 Gateway / sandbox 收束；供应商请求 `0`、合成费用 `0`。该结果覆盖原生装配和隔离，真实供应商与飞书尚未验。

---

## 5. 历史基线与已固化工程经验（Messages 路径）

以下记录源自开发期直接 Messages API 适配器的真实联调与加固（映射见[旧项目调研](../implementation/legacy-agent-handoff.md)，现场记录见[真实工具联调](../implementation/mvp-tool-workflow-live-2026-11-29.md)）。它们确立了平台工具围栏与错误恢复语义，**但不计入 OpenClaw Gateway 协议验收**：

- **直接适配器与 PR06 基线**：开发期接入了 Anthropic 兼容 Messages API 的 `RoleExecutor` / `ModelToolExecutor`，在两角色飞书切片中实测调用 `load_skill`、`write_artifact` 与 `submit_questions`；五角色 MVP 扩展至逐步读取真实上游文件及所声明 Skill，并禁止审计节点写入 `app/`。PR06 在直接 Messages 适配器内实现了可选工具、多轮回执与有界循环，作为内核工具围栏基线。
- **完整草稿修复与防截断**：沙箱失败后，同一研发节点重试必须读取本人上一次隔离草稿的全部完整文件（真实联调中测试文件超过 12 KB，禁止仅截取头部导致丢失尾部失败用例；单文件仍受 60 KB 上限约束）及沙箱错误证据，保留未受影响代码，避免全盘重写引入新回归；失败草稿绝不升格为正式产物。
- **单次工具参数纠错**：对模型返回的工具参数（产物 ID、内容、字节上限）做严格校验；出错时返回结构化错误回执给同一角色，最多允许一次即时修正；两次仍错则记账失败且不发布草稿。
- **三文件交付与首页可执行性**：当节点仅声明三个交付文件时，前端脚本必须可在这三个文件内完成交付（动态 CSP nonce 须在服务端响应头与 HTML `<script>` 中保持一致，或由已声明产物提供同源外部脚本）；沙箱测试必须实际请求首页并核验 HTTP 200、策略与脚本一致性，不能仅做静态 HTML 字符串断言。
- **包配置解耦**：项目类型专属要求（如特定表单字段、错误码场景等）已抽离至版本化团队包的节点 `instructions` 与角色 `Skill`，运行时桥接层只负责传递需求、授权上下游、失败证据、Wiki 接缝与工具权限。

---

## 6. 实测记录台账与验收门禁

### 6.1 候选阶段证据台账（严格区分夹具与局部真值）

| 类别 | 对象 / 日期 | 实际验证范围与结果 | 明确边界（不可外推） |
| :--- | :--- | :--- | :--- |
| 开发期 Messages 路径 | 2026-11-29 及 PR06 | 五角色真实项目工具调用、受控文件产物、沙箱重试与内核工具围栏通过 | 仅证明 Messages 适配器及工具围栏，**不计入 OpenClaw Gateway 握手验收** |
| PR13 候选 Gateway 预检 | `76e8229`（2026-12-02，原记录归档路径 `../archive/acceptance/2026-12-02-gateway-zero-model-preflight.md`，当前 `main` 不存在该文件） | 1. 零模型控制面双 `session` 连通通过<br>2. 独立 SDK 双 Docker 仅文件工具隔离读写与无网通过<br>3. 真实 `agent → agent.wait → GATEWAY_OK` 完成**一次**零工具回声<br>4. 双口径费用实录分列：供应商 `list` `0.00062167` / Gateway 保守 `0.00123905` | 仅针对 PR13 独立候选代码与受限场景；原默认 Colima 历史盘满问题属当时环境现象，**不构成当前阻塞** |
| 本轮单测/集测夹具 | 当时候选（主线基线 `ffc54a81`） | Fake Gateway RPC 与真实本地 SQLite/文件夹具覆盖状态机、费用未知、托管费用证明、急停、声明式上限、返工字节与真实 Wiki 编译/检索来源绑定；本工作树最终 `566/566`、`npm run check` 与 whitespace 检查通过。root 集成采用正式 CrewDb schema，raw 层不再误接正式 Workflow；追加两项原生兼容后，三套定向 `46/46`，根集成全量另记 | **不得以 Fake Gateway RPC 代替真实 Gateway 握手与协议测试** |

### 6.1.1 候选阶段 Linux 局部原生证据

- 固定本体 `openclaw@2026.11.12`、SDK 同版 / wire 4，私有 Node `24.22.3` 官方 ARM64 包及 SHASUM 校验通过；原 `/usr/local` Node 与常驻服务未改。SDK / core 已装 `ws@8.23.1`。
- 官方 sandbox Dockerfile SHA `36a2efce2365d8dd20dfef56c3969e803af97a0edfef8a88404ae7134a3ab0fb`；固定 Debian `FROM` digest `sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f`，实际 image ID `sha256:663d12b367ba9e5c02d82d0c30d3265c77db7d5a0d410f6c6abac2d9ab9fbde1`。
- SDK 双会话真实文件读写、无网、宿主合成敏感文件、跨会话和 symlink 负测共 `12` 断言通过；独立 native Gateway 的 local SSE 捕获实际只声明 `read/write/edit/apply_patch` 四工具，模型运行时为 `openclaw`，私有进程和 registry 已收束。`allow: read` 会隐式放行 `skills_read`，已显式 deny `skills_read/skills_search` 并重验。
- 上述使用本地 Responses 夹具、合成 key / usage，供应商请求 `0`。组合 Managed 探针先后因 fixed core 同值 API 继承、fresh 空 baseline 缺模型元数据而在派发前拒绝；均依据真实字段最小修正并保留负测。重跑实际 Gateway + broker（仅 `fetchImpl` 返回本地 SSE）+ Managed + SDK 文件工具通过：3 次本地 Responses、付费边界 marker 1 次、2 份真实文件写入与 hash 收集，fresh 计量 input 30 / output 9 / cacheRead 0 / cacheWrite 0 与 3 张合成 broker 回执一致，返回 `gateway_broker_receipts`。供应商请求 0 / 合成费用 0，进程与私有 registry 收束；这证明原生工具执行与组合证据链，不代表真实供应商计费或飞书验收。
- `npm audit --omit=dev` 的根应用与 core prefix 口径分列：root 应用 `0`；固定 OpenClaw core `18`（high `4`、moderate `14`、critical `0`）。实际高危叶子为 `tar@7.5.22` 与 npm 内嵌 `undici@6.29.0`；本候选只开放 file tools、回环 provider 与私有 sandbox cleanup，不启用 npm / archive 导入入口。该入口限定说明不能外推为整个 core audit 清零。

### 6.2 明确尚未验证项（严禁标为通过）

以下能力在当前及 PR13 记录中均**尚未完成实测验证**，须在后续 `CI/CD → 真实飞书全链回归` 阶段逐项闭环：

1. **真实模型驱动的工具文件循环**（含 `read` / `write` / `edit` / `apply_patch` 多轮真实读写修改）。
2. **活动任务真实取消**（`sessions.abort` 生效及 `queued` 清理验证）。
3. **进程重启后的远端未知态核账**（原子基线恢复与不重派验证）。
4. **飞书五角色真实全链回归**（含统一 Wiki API 接入后的双 runtime 一致性）。
5. **人审返工闭环、Docx 预览及 `owner` stop 终止流程**。

### 6.3 本模块完成判定

- **候选代码静态与单测门槛（不代表可合并）**：桥接、上下文、计量、托管 host/manager、`runtime-error` 与测试完整落地；不触碰 `db.ts`、入口、`package` 与 `workflow`；Fake Gateway RPC 单测覆盖 `2026.11.12` 契约映射、工具/scope 隔离、四 token 与价表 fail-closed、`rawbaseline` 返工校验及 `role`/`packHash` Wiki 绑定，且全量自动化测试（如 `npm test`）通过。
- **合并与上线门槛**：遵循用户要求，候选 PR 的 CI/CD 通过后，先在独立测试环境完成该 PR 对应的真实飞书链路回归，明确批准合并后再升级常驻；未完成外部验收不得仅凭夹具绿灯放行。
- **模块状态切换为“完成”的最终门槛**：上述 6.2 节全部未验证项均在私有 `openclaw@2026.11.12` + 固定 Docker 沙箱 + 真实飞书全链环境中跑通并留存可核验日志与产物证据，且 root 集成 `runtime_sessions` DDL 与统一 Wiki API 后整库回归通过，本页状态方可改为完成。
