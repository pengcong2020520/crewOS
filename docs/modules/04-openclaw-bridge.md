# 04-openclaw-bridge · OpenClaw 角色调度

状态：部分。固定真实 Gateway 已完成无模型握手、空会话、幂等重放、闲置取消与设备 token 重连预检；首次实测发现的 scope、规范 key 和用量缓存就绪差异已修复，宿主政策核验与两会话零模型回归通过。原 Colima 数据卷写满后，已在不激活全局 context 的独立测试 profile 构建官方原样沙箱镜像；官方公开 SDK 已在停网关的离线模式创建两会话独立容器，实测私有读写、跨会话/合成宿主/符号链接边界与无网，并经 Gateway 文件接口回收产物；远端 agent 已在独立零工具配置完成一次有界真实回声，已用同请求的供应商原始 JSON 核对四类 token，版本化保守估价可作为预算上界；该估价不冒充实收，真实模型工具循环及飞书 Gateway 角色链尚未验收。Pi SDK 已在受控单群完成五角色、两道人审、独立 Docker 审计、文档原位返工与最终完成。Pi 常驻生产运行及 OS 级角色隔离仍待验收。

2026-12-02 候选补充：五个 Pi 角色在隔离飞书项目完成书签、独立无网 Docker 测试 10/10、审计 PASS 与交付 Docx 初次同步；首关口批准已实测。终审打回的文档节点触发 `PI_TIME_LIMIT`，保留未知结果尝试并阻断重发，原位修订和最终完成尚未通过。详见[现场接续记录](../implementation/pr13-main-integration-2026-12-02.md)。本次不改变 Gateway、ACP 或常驻生产运行的验收状态。

后续已从供应商逐次回执核对未知费用并通过现有方法调和。真实飞书原话题重试只重跑文档节点，原 Docx 更新到 v2 / revision 25，负责人在新终审卡批准，项目进入 done / done 并回帖完成及链接。前四节点的血缘、成本与书签时间均与恢复前一致，五个当前书签均完成，未闭合尝试和执行租约为 0。此结果仅关闭 Pi 受控候选五角色业务链门禁，不关闭 ACP、Gateway 或生产隔离门禁。

## Spec

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L3，里程碑 M1，目标源码 `runtime/openclaw-bridge.ts`。
- **责任与外部契约**：通过真实 Gateway 协议运行角色节点，传递锁定包版本、隔离空间、远端幂等键和取消信号；失败明确返回。
- **依赖边界**：仅依赖协议层和已验收的上游模块；与飞书、模型、Docker 等外部系统的交互必须通过显式适配器。

PR07 的三条运行时相互独立：`openclaw` 走 Gateway RPC，`acp:codex` 走 ACP stdio，`pi` 走 Pi SDK。它们共用 CrewOS 工作流、角色空间、预算和取消契约，但不互相冒充完成。2026-11-29 核对的版本为 `@openclaw/gateway-client@2026.11.12` 与它精确依赖的 `@openclaw/gateway-protocol@2026.11.12`，以及独立的 `@earendil-works/pi-coding-agent@1.7.0`；这些版本须在同一 Gateway/模型环境实测后才标记验收。参考 [Gateway 客户端](https://docs.openclaw.ai/gateway/clients)、[会话控制](https://docs.openclaw.ai/gateway/protocol/rpc-session-control)、[Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)。

飞书候选联调对三个适配器分别 opt-in，并额外要求显式测试模式、唯一的准入测试群 ID 和独立数据库；缺任何一项都保持默认发布门禁。该群 ID 既用于入口事件过滤，也用于团队包 registry 的 `forChat`、`forProject` 复核。候选模式只证明受控测试链路可运行，正式 CrewPack 发布仍取决于各运行时的外部验收。

Gateway 连接由宿主持有设备身份及 token 存储，按最小 `operator` scope 握手。每个项目 × 角色使用不同物理 session；服务启动/重连核对会话归属和未完成 run，事件以远端 ID 去重。`sessions.create`、`agent` 与 `agent.wait` 使用持久幂等键；已发送但结果未知的请求先核对远端状态，不盲目重发。`sessions.abort` 指向准确 run/session，并清理排队输入；`request` 的 AbortSignal 只取消等待，不能代替远端中止。
远端连接只接受 `wss:`；明文 `ws:` 只允许本机回环地址，URL 不承载用户名或密码。

Gateway 主机须配置沙箱 `mode: all`、`scope: session`、`workspaceAccess: none`、会话可见性 `self` 且关闭跨 Agent 工具；这些配置仍需用真实五角色与恶意跨会话读写测试验证。[沙箱作用域](https://docs.openclaw.ai/gateway/sandboxing/modes-scope-and-backend)、[工作区访问](https://docs.openclaw.ai/gateway/sandboxing/workspace-access)、[会话工具](https://docs.openclaw.ai/gateway/config-tools/sessions-and-subagents)给出配置语义。输入仅传当前节点声明的内容；输出必须从该 session 的私有文件区取回、校验大小与路径再交给 `RoleToolWorkspace`。`sessions.files.set` 不是普通输入上传接口，不能据此设计写入链路。费用或使用量缺失时保守阻断，不能把未知当零。

真实 Gateway 预检先在被 Git 忽略的私有任务目录安装与客户端同版的 `openclaw@2026.11.12`；不改根依赖、不安装系统 daemon。网关使用独立状态/配置/工作区、随机私有 token 和回环监听；不载入飞书通道或模型凭据。先验证固定客户端握手、真实 RPC 参数/响应、空会话及沙箱策略，再核对取消接口与跨会话文件边界。零模型预检不证明真实模型、费用、急停或飞书端到端通过；这些项目仅在后续有界模型与单群候选现场分别关闭。

固定 Gateway 的 `toolOverrides` 需要管理员 scope，候选适配器仍只请求 read/write。省略该字段前，必须从真实 `config.get` 核对已应用配置哈希与当前版本一致、全会话私有无网沙箱、显式文件工具白名单、自身会话可见性与关闭跨 Agent 工具；每个目标 Agent 不得覆盖该围栏。创建空会话后，再通过 `tools.effective` 核对 live-session 工具仅有 read/write/edit/apply_patch。任一证明缺失、未应用或发生变化时，不发送模型任务。该候选只允许文件工具，shell、联网工具及其他运行时需要独立门禁。 固定版本默认的 Tool Search 目录控制器可使模型请求出现 dispatch_action/tool_describe/tool_search，`tools.effective` 的可执行工具集合不等于最终请求定义。独立零工具回声须再设 `tools.toolSearch: false` 与 `deny: ["*"]`，并核对实际请求无工具定义；目录控制器不能作为底层工具权限的放宽依据。

会话 key 必须预先构造为 `agent:<agentId>:crewos:<projectId>:<roleId>` 并严格核对返回值。存量会话 key、物理 ID 或 Agent 归属不明时失败，不创建旁路新会话。用量缓存刷新中只在有限次数和短总时限内重查，服从项目急停与节点总时限；没有 fresh 且可核算的费用不得发布。

派发和产物收集前须核对当前会话执行政策，拒绝 sandbox/exec/native runtime/工作区覆写及无法归属的活动 run。固定创建幂等键只用于恢复创建；当前会话行的已解析 agentRuntime.id 必须为 openclaw，不能按沙箱配置推定实际运行器；provider/model/目标 Agent 显式本体政策超出 OpenClaw 时拒绝。复核先读取当前活动态，再以新的只含 key/agentId 的采用请求取得未缓存 entry，核对物理 ID 不变；若远端会话消失，新建空会话也不得继续派发。已有未知历史费用不能被吸收为新 baseline。连接等待也必须服从调用的取消与总时限，晚到连接不得发出已取消的 RPC。

Gateway 计量区分预算占用与供应商实收。首版只锁定 `models.mode: replace` 下单一声明的 `gpt-6-luna` 与 OpenCode Go Responses 路由，拒绝模型层 api/baseUrl/headers 覆盖；四类 token（普通输入、输出、缓存读取、缓存写入）均完整且用量 fresh 后，使用模型模块同一版本价格表计算保守预算上界；缓存时效未知沿用较高 12 小时价，累计 delta 触及长上下文档位时用较高档。`costUsd` 保持预算占用语义，来源明确为 `gateway_estimate`，不得把 Gateway `totalCost` 或余额扣款 0 当实收。可信供应商回执可独立核对，不重复加账；预算上界高于实收不阻断已知完成结果，也不宣称实收已经相等。

Gateway 在现有事件表持久化 v1 计量快照：精确物理会话/请求/run、四类累计 token、原 Gateway 估价、价格版本/来源/规范化 hash 与路由。派发标记和 baseline 快照原子写入；重启时没有匹配快照、价格 hash/路由变更、未知模型/缺少 token/用量回退或仍不明的运行结果，都不重派请求。成功、失败及取消后的已知用量都保留 `cacheWriteTokens` 和估价来源；此元数据不成为第二笔费用。无需为计量快照新增数据库表或列。

独立 Pi 路径显式建立每个项目 × 角色的 `createAgentSession`、私有 cwd 和内存会话，不自动发现宿主工具/Skill；只挂受控工具及资源加载器。`abort()` 后等待 `agent_settled`，检查费用和声明输出后才允许提交。这条路径不是 OpenClaw 内部的 Pi 别名，须单独验收。

Pi 的 `read_file` 工具说明和节点提示必须列出当前 `dependsOnArtifacts` 的准确输入 ID 与当前输出 ID，角色 Wiki 只来自本角色加载内容，不得暗示 scratch 含 Wiki。`RoleToolWorkspace` 对未声明输入、未授权目录和路径的拒绝仍是最终围栏；工具被拒后把结构化错误返回同一 Pi 会话，累计最多四次供模型改正，第五次中止并保留已发生费用。外部取消、预算和时限不进入可恢复错误配额，仍立即终止。成功纠正后才能发布产物；失败草稿不能进入关口。

Pi 研发节点的 `test` 工具仅在固定无网 Docker **测试进程**正常启动后以 1～124 的退出码失败时，向同一会话回传**仅本次沙箱 stdout/stderr** 的有界诊断，供角色修改声明文件后复测；密钥值、凭据字段和宿主私有路径先脱敏，数据库只记录失败码，不保存原始测试输出。超时只回 `PI_TEST_TIMEOUT`；Docker 启动、命令调用或异常退出码只回 `PI_TEST_SANDBOX_UNAVAILABLE`，不把宿主异常文本传给模型。非零退出、超时或命令启动故障均不得把 `testPassed` 标为真；即使模型自行声称通过，最终仍须由工作流在提交前独立运行沙箱及最低用例数检查。外部取消仍立即中止，不作为可恢复测试错误。

进入后续角色时，Pi 提示须带入项目当前已批准的关口选项。独立审计角色还须读取工作流刚写下的 `audit_sandbox_test`，核对该回执的源码哈希与当前声明产物一致，然后只传退出状态、用例数与哈希摘要，不把原始测试输出或其他项目事件暴露给角色；缺失或错配时拒绝执行审计角色。

Pi 运行时从独立的 `CREWOS_PI_PROVIDER`、`CREWOS_PI_MODEL`、`CREWOS_PI_API_KEY` 选固定模型；只允许 SDK 静态目录中的已知模型。`DefaultResourceLoader` 明确关闭 extensions、宿主 Skill、上下文文件和模板，`SettingsManager` 与 `SessionManager` 用内存实例。自定义工具仅通过 `RoleToolWorkspace` 读取节点声明输入/Skill、当前角色 scratch 和节点输出；测试工具仅调用节点固定命令的无网 Docker 沙箱。每次工具 ID 唯一，最多 24 轮/48 调用/10 分钟，节点限额只能收紧。逐次响应必须有可核算的 USD 费用：优先供应商回传实收费用；仅 `opencode-go` 的已核实精确模型可使用 [模型价格兜底](06-model-proxy.md)，其余目录估算不直接当账单。急停和预算越线均先中止 Pi 会话，再禁止发布。缺失费用、模型错误或未写齐声明产物不可被文本回复冒充完成。

## Plan / Tasks

1. 固定输入输出类型、失败语义和持久化字段，并补对应测试夹具。
2. 核实实际 SDK v4 接口；实现适配层和超时/取消；不得退化为本地模板。
3. 更新本页实测命令、环境和证据，再运行完整 `npm test` 回归。

PR07 分段施工：先 ACP 进程与通用运行时路由，再 Gateway 连接/会话/幂等/中止，最后独立 Pi SDK。为每段写协议假服务契约测试；真实 Gateway 与 Pi 模型环境分别验收握手、五角色隔离、重连、停止、费用及输出，再更新状态。

开发期已接入 Anthropic 兼容 Messages API 的直接角色会话适配器；本轮又接入受限的 `ModelToolExecutor`，在两角色飞书切片中实际调用 `load_skill`、`write_artifact` 和 `submit_questions`，验证真实工具事件和产物。它仍不替代本模块最终要求的 OpenClaw Gateway 协议验收。映射见[旧项目调研](../implementation/legacy-agent-handoff.md)，现场证据见[真实工具联调](../implementation/mvp-tool-workflow-live-2026-11-29.md)。

本轮 P0 已补真实 `tool_use` 适配器作为受限开发期 `RoleExecutor`：仅允许当前节点声明的产物工具，记录工具调用及失败，不以文本回复或离线模板充数。OpenClaw Gateway 仍需独立验收。

五角色 MVP 扩展直接适配器以服务研发、审计和文档角色，逐步读取真实上游文件及所声明 Skill，严禁审计写 `app/`。这仍属于受限 Messages 执行路径，不能将其结果冒称 ACP 或 OpenClaw 已验收。

真实沙箱失败后，同一研发节点重试必须读取其本人上一次隔离草稿和沙箱错误，形成明确修复输入；不能无反馈地重新采样相同代码。失败草稿不得升格为正式产物。

测试文件在真实联调中超过 12 KB，截取头部会丢失尾部失败用例。修复输入须包含三个完整的上轮草稿文件（各文件仍受 60 KB 产物上限约束），并要求保留未受错误影响的实现与测试，避免每次重写整套逻辑造成新回归。

对模型返回的单个产物工具参数做严格校验；若产物 ID、内容或字节上限错误，将结构化错误作为该工具回执反馈给同一角色，最多允许一次即时修正。两次仍错则记账失败，不发布草稿。

本轮研发工具只声明三个文件；页面脚本必须在这三个文件内可交付。若采用 CSP nonce，服务端响应头与 HTML 脚本标签须使用同一动态 nonce；若采用同源外部脚本，服务端必须从已声明产物提供实际脚本。沙箱测试须请求首页，确认返回 200、策略与脚本一致，不能以静态 HTML 断言代替浏览器可执行性。

现在将项目类型专属要求移到版本化团队包的节点 `instructions` 与角色 Skill：平台适配器只传需求、声明的上下游、失败证据及工具权限，不再携带报名页昵称、HTTP 503 等某次联调专属提示。后续受控 Agent 循环单独验收，不把本次 prompt 解耦当作循环完成。

## Harness 验收

五角色逐一握手；同节点重试不双写；取消在限定时间生效；角色错误和 token 用量可追踪。

PR07 还须证明未知运行时不回退；Gateway 重连后远端运行不重复；session 文件越权、跨角色工具和缺失费用均阻断；Pi 不复用 OpenClaw 连接。离线 fake server 只证明契约，不证明外部系统已验收。

Pi 增量回归：假会话先以未声明 artifact ID 请求 `read_file(input)`，确认工具实际未读文件、收到可修正错误，然后以声明的输入 ID 成功读取并提交；连续五次越权请求须触发 `PI_TOOL_REJECTION_LIMIT`，不提交 checkpoint/版本或产物。再用原飞书话题 `/retry` 验证真实第二角色能完成，方可声称这条候选链路恢复。

五角色施工前补一条研发回归：第一次 `test` 返回非零及含敏感字符串的长回执，Pi 只收到限长脱敏诊断；角色修改源文件后同会话复测通过，工作流再独立验证并发布。未复测或第二次仍失败不能发布；工具事件不得含原始敏感回执。

2026-11-30 证据：[独立运行时验收记录](../implementation/runtime-adapters-acceptance-2026-11-30.md)。Gateway 假服务验证请求/会话/文件/费用/取消及重启账本；Pi 固定 SDK 在私有目录无网络初始化并完成 OpenCode Go 真实模型首节点两次预检，合入最新主分支后 `npm test` 132/132。真实 Gateway 未具备，不能据此关闭本模块。

PR06 先在直接 Messages 适配器内实现可选工具、多轮回执和有界循环，作为 PR07 OpenClaw/ACP 适配器的本地安全基线。该回归只证明内核工具围栏，不计入 Gateway 握手验收。

Gateway 计量增量 harness：`test/openclaw-gateway-metering.test.ts` 复用真实回执的安全数值，证明 3 普通输入 + 4939 缓存写入、8 输出按既有 12 小时价得到 $0.00123905，覆盖供应商列表费用 $0.00062167；两者不重复加账，也不要求实收与预算上界相等。`test/openclaw-gateway-executor.test.ts` 另验证四类 token/价格 hash 事件留存、baseline 与派发标记原子提交、数据库重启后的缺失/变更快照零重派、零 token 但非零历史报价拒绝、模型路由覆盖拒绝。Gateway 与价格定向 30 项、工作树完整 430 项通过；没有新增模型请求或重启服务。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。

## 2026-12-01 PR13 主线接续

从交接 PR28 的 `origin/main` `0a1f35b` 创建独立工作树，手工整合 PR13 的候选适配器。保留主线管理员造队、可信关口返工、产物版本/outbox 与预览事件处理，保留五角色团队包 0.2.3 的 Node 服务、HOST/PORT/CREWOS_DATA_DIR 交付约定。依次执行完整 `npm test`、`npm run check` 与适配器定向 harness。真实飞书、Gateway 和 ACP 证据分别登记，外部验收完成后再评估合并门禁。

组合复核发现 Pi 提示未共享主线的可信关口和终审打回上下文。接续修复提取现有 Messages 的同一账本读取逻辑供两适配器复用，保持用户自由意见在任务层，已批准事件序号在系统层。新增回归覆盖 Pi 开工批准、终审打回后审计返工中的持续意见、意见失效和缺失关口零模型拒绝。修改五角色技能与节点指令后版本升为 0.2.4，保留 0.2.3 的运行环境约定。

2026-12-02 组合回归 339/339、TypeScript 检查通过。Pi 审计摘要改用主线 `hashSourceArtifacts` 的 v2 带边界哈希，拒绝旧格式和不匹配源码；两条审计返工回归恢复通过。Pi 与 Messages 共享可信关口元数据和持续打回意见。当前真实飞书候选已连接，测试需求发送成功且平台事件日志为 SUCCESS，但本候选无入站事件帧和项目记录，继续核对唯一业务长连接。见[接续验收](../implementation/pr13-main-integration-2026-12-02.md)。

五角色终审使用 `releaseEvidence` 且审计后经过文档节点，共享上下文同时识别该终审路径，使文档官能够收到原话题打回意见。生成三角色直接审计后终审路径继续保留，两者均有回归。

2026-12-02 真实飞书首关打回发现 Pi 未读取开工关口的自由修改意见。修复把当前节点 rejectTarget 对应、同项目且由负责人提交的最近 reject 作为任务资料传入，绑定事件序号并限制在声明工具/路径内。新 approve 后旧 reject 失效，定向回归证明缺失/错误负责人不进入模型。

真实 Pi 研发在修复后结束但缺少未修改 HTML 的再次提交，触发 PI_REQUIRED_WORK_MISSING。适配器在既有费用、轮数、工具与时间上限内最多提供一次缺项反馈，只针对缺失输出/技能，测试未通过仍立即拒绝；第二次仍缺项则失败。新增同会话补交回归。
