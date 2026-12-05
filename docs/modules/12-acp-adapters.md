# 12-acp-adapters · ACP 特种角色插槽

状态：部分。固定 Codex ACP 已在 P-0019 真实任务生成并发布三文件，builder/audit 对同一源码各完成 `20/20` fresh Docker；P-0022 活动 builder 尝试由负责人真实 `/stop` 后 `ACP_ABORTED`，已知费用只结算一次且资源清理。外层 UID65534、无网、只读围栏保持；原生 child、跨机恢复和其它 ACP 宿主未验。见[原生链验收](../archive/acceptance/2026-12-04-native-agent-wiki-acp-live.md)。

现行父进程模型中转已抽至 `apps/server/src/agents/model-response-broker.ts`，由 ACP 与受管 OpenClaw 共用；下方预检阶段记录中的 `acp-response-broker.ts` 是当时的文件路径。ACP 执行器、协议、错误码、回执与结算来源在本次抽取中不变，见[迁移决定](../implementation/generic-model-broker.md)。

---

## 0. 私有预检阶段记录（历史）

| 维度 | 当时状态与事实边界 | 判定效力 |
| :--- | :--- | :--- |
| **候选代码范围** | `apps/server/src/agents/acp-codex-executor.ts`、`apps/server/src/agents/acp-response-broker.ts`、`apps/server/src/agents/acp-linux-launcher.ts`；桥接与预检脚本 `scripts/acp-uds-bridge.mjs`、`scripts/acp-linux-preflight.mjs`、`scripts/acp-linux-native-tools-preflight.mjs`；纯文件回收器 `acp-output-reader.ts` 与原生角色指引生成器 `acp-role-bootstrap.ts`。 | 候选实现；不动共享 `schema`/`router`/`error`（由统一层维护） |
| **已通过验证** | Guest 私有 candidate + 独立 `runtime-prefix`（26 packages）通过 G1 与 G2 本地夹具；本候选分支全量 `533/533` 通过，原生角色本体针对测试及类型构建通过；根分支共享整合另行验收。 | **仅证明**真实原生代理、工具与 UDS/OS 隔离；planner 为本地夹具，供应商与整模块待验 |
| **本阶段硬边界** | 无正式 `env`、主库、常驻服务或 Bot 改动；**不提交、不部署、不产生模型费**；不依赖未安装的 `bwrap`，不关闭 AppArmor/userns。 | 真实模型联调、供应商计费与飞书接入均须单独放行 |

---

## 1. 规范（目标态与共享契约）

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L3，里程碑 M2；原规范目标 `runtime/acp-adapters.ts`。

### 1.1 外层 Attempt、幂等与 UsageProof

1. **派发与 CAS**：外层 `DurableRuntimeExecutor` 在 dispatch 前持久 claim，向 executor 提供稳定 `input.idempotencyKey` 与 `runtimeAttempt: { attemptId, markDispatched(): void }`；通用父 broker 仅在真实上游 `fetch` 前同步幂等 CAS 调用 `markDispatched()`，`initialize` 不触发。
2. **持久回执与 Proof**：通用父 broker 调用适配器的 `recordReceipt` 按逐次 `intent`/`receipt` 顺序落盘；适配器仍须执行 `fsync + readback`。ACP 终态 `settled` 必须具备 `usageProof: { source: "broker_receipts", requestKey, receiptSha256, settled: true, usageComplete: true }`（`receiptSha256` 为排序键 canonical 持久 receipts SHA）；OpenClaw 保留自己的 `gateway_broker_receipts` 来源。
3. **计费与缺证语义**：已知费用只信固定 Go 路线 `usage.opencode.list_cost`，`usage.cost` 余额实扣不可替代（缺 `list_cost` 即 `unknown`）；Responses `input_tokens` 为 provider-inclusive，未核 `cacheWrite` 不得造 `0`。无完整 proof 记为 `unknown` 并保留已知部分费，**禁止自动重新派费**。 费用结算独立于产物成功：错误／取消时，只要双端清理及全部 durable 回执完整即可 settled；成功交付仍必须 native end_turn 与完整声明产物。

### 1.2 上下文、Wiki 与产物发布边界

1. **必填 ContextBuilder**：ACP 构造器必填 `contextBuilder`，使用共享 `external-role-context` helper，须包含：已批准选项、自然补充、来源附件/授权上游、旧 `BLOCK` 只待核、审计真实测试证据、文档类型规范、负责人打回反馈。
2. **Wiki 最小注入**：Wiki 仅注入本角色 query hits，不 stage 其他角色或整包。
3. **基线与产物回收**：执行开始捕获旧 baseline；回收仅取节点声明清单并逐项校验拒 `symlink`、合法 UTF-8、大小上限与内容 `hash`（落入 `RoleToolWorkspace`），收集全部声明输出后调用 `assertChanged`；负责人直接打回的目标不得全部保持已发布基线原字节，禁止空返工。fresh 无网 Docker 测试与发布仍由 Workflow 独立执行。

### 1.3 生产 ACP 固定外层隔离候选

实际 `workspace-write` 的四个原生命令均被固定 Codex 的 `bwrap` 拒绝创建 namespace；同期 PID peak 59/64、pids.events max 0、内存 peak 90.5 MiB/256 MiB、OOM 0，不能归因为 Docker 资源耗尽。保留 AppArmor/userns/seccomp/NNP，不关闭限制绕过。

维护者因此明确准入 `verified-outer-container-code-mode` 为唯一生产 ACP profile 候选：Codex 内层为 full-access，权限边界由每次 inspect 核实的外层 rootless、network-none、RO root、UID 65534、caps0/NNP、精确 mount 与 UDS 实施；不允许宿主无围栏运行，也不静默切换 profile。原生工具与资源容量须实测通过；本轮单角色由 CrewOS engine 编排，不支持原生派生 child，目录常量不表示运行已就绪。

固定资源候选改为 pids 128、256 MiB、1 CPU：原64的outer工具夹具在PID peak64/pids.events max2时Node测试超时，内存peak100.7 MiB且OOM0；本轮只调PID额度，继续保留全部文件、网络、UID与权限限制，需用同一夹具对照验证。

收到取消时先并行 abort/drain 父 broker 和回收容器；ACP cancel notify 最多等待 250 ms，不能让其背压或容器清理延后上游 abort。供应商 input 保留 inclusive 原回执；进入 Workflow 的普通 input 为 total−cacheRead，金额仍只用原 list_cost。

`functions.exec` 内部函数次数不等于 ACP 展示事件数。节点显式声明 `maxToolCalls` 时必须在任何供应商派发前以 `ACP_TOOL_CALL_LIMIT_UNSUPPORTED` 拒绝，doctor 同样诊断；未声明时仍有固定 OS 与该 attempt 的请求／费用／时长硬界；本轮原生 child 未准入，已测 child 请求按 schema 拒绝，不把未完成的派生执行宣称为预算共享验收。展示事件保护不能冒充精确总工具次数。

### 1.4 共享双模式 Broker 与容器隔离基线

- **`echo` 策略（基线）**：保持单请求且 `tool_choice: "none"`。
- **`native-tools` 策略（受控候选，非真实模型验收）**：默认及允许上限 `24` 请求（对齐协议既有 `maxRounds` 上限，节点声明只能收紧） / `$0.30` USD / `256 KiB` 每请求 / `8192` output（native 默认 64 KiB / 4096；echo 仍 57 KiB / 512），每次 reserve 按保守上界预留；仅允许 exact `function`/`custom` schema canonical SHA 白名单；显式拒绝 provider `web`、MCP、`remoteinput`、`redirect` 及任何未知字段。
- **请求数对齐与失败回执**：生产 ACP host 与 native broker 默认／允许上限均为 24；25 或非法值在外发前拒绝。请求数不等于精确工具调用数，原 32 条展示事件保护不变。echo 仍为 1 请求，私有 smoke 显式 5 轮与小额度 fixture 不变。仅 broker 明确因请求数拒绝且实际外发数已达到有效上限时返回 `ACP_REQUEST_LIMIT`，提示执行轮数已达上限、费用保留；用户停止与总超时优先，预算／忙碌／未知／供应商终止不得误判。预算 `$0.30`、输出 token、180 秒单次等待与既有节点总期限、文件／网络／工具权限、结算和清理门禁均不随轮数变化。24 轮候选的本地 HTTP 夹具实际完成 24 张回执，第 25 次零转发；定向 33/33、全量 `npm test` 663/663 与类型检查已通过，均未新增供应商费用。CI/CD 及真实完整链须后续负责人触发验证。
- **本轮补强契约**：请求大小、输出 token 与 reserve 只由可信构造项决定；reserve 至少覆盖声明上界的 `bytes × 0.5 / 1e6 + outputTokens × 0.75 / 1e6`，模型不能升限。UDS 与回环 HTTP 两种 listener 均保留相同固定路由与回执规则。
- **CodeMode 审批**：固定 0.172 首次请求可以在零供应商 capture-only 模式保存工具定义；捕获不等于授权。宿主审读后才把完整 canonical hash 与版本写入 agent 未挂载的私有策略文件。`input.additional_tools` 的 namespace 目录仅限显式 `codex-responses-lite` 协议，默认 Responses 模式拒绝该目录；不得从任意请求自动生成允许列表。原生 read/write/edit/Node test 夹具与供应商模型分列，外层 Linux 容器隔离不得退化为宿主无围栏执行。
- **回收读取补强**：在容器已停止后，按声明路径以 nofollow/nonblock 打开，执行有界循环读取，并核对 fd/path 前后 inode、大小与时间；替换、截断、部分读取及无效 UTF-8 均拒绝。
- **容器与 UDS 约束**：UID 501 rootless 固定 Node 容器（`uid 65534`），强制 `--network none`、只读 rootfs、`capEff=0`、`noNewPriv=1` 及 `memory.max=268435456`、`pids=128`、`cpu.max=100000 100000`；仅 `inputs/`、`skills/`、`wiki/` 挂载 `ro`，`outputs/`、`scratch/` 挂载 `rw`；禁止挂载 DB/`env`/HMAC/`home`/Docker socket。容器经 `127.0.0.1 -> UDS` 访问父 broker（UDS 权限实测且不依赖 `cwd`），取消时下发 ACP 取消并强制回收容器。

### 1.5 原生 Codex 角色本体注入与硬边界

角色 bootstrap 须同时说明当前 ACP 写入根和后续固定测试根；两种目录的现行映射统一见[计算沙箱路径契约](13-docker-manager.md#acp-交付与固定测试的路径契约)。角色应在提交的测试里按文件相对位置引用源码，不能把当前可写的 `/work/outputs` 作为测试容器的绝对路径。

- **当前缺口与机制基准**：模块 12 固定 `@openai/codex` 0.172.0、`@agentclientprotocol/codex-acp` 2.12.1 与 SDK 2.12.0；现 ACP `session/new` 设 `cwd=/work`、`trust_level=trusted` 且未禁用 project docs，本次补齐此前仅置于 `session.prompt` 的角色本体：父进程生成并只读挂载 `/work/AGENTS.md`。官方默认 `project_doc_max_bytes=32768`，`context/user_instructions.rs` 仅将其作为 `agents_md.instructions` 的 user 片段注入，不能称作 system/developer 优先级。
- **受控生成与内容门禁**：父进程按项目锁定 `pack+role` 生成独立 `AGENTS.md`（不改源 pack），整合该角色 `IDENTITY.md`、`SOUL.md`、`AGENTS.md` 原文并附加可信实际工具与目录适配；须显式声明 `load_skill`/`read_file`/`test` 等源文工具名并非原生可用 API，保留职责且不使用缺失接口。bootstrap 严禁包含需求、低信任 Wiki、旧 BLOCK、业务对话或用户附件；UTF-8 总字节必须 `<= 32768`，超出时明确拒派，严禁静默截断角色规则。
- **只读挂载与运行时边界**：生产环境须精确只读单文件挂载至 `/work/AGENTS.md`，每次启动 `inspect` 新增校验 `source`、`target`、`RW=false` 并核实源为常规文件，模型不能修改该文件。维持现有 rootless Linux 沙箱（UID 65534、`netnone`、RO root、`cap0`、NNP、`pids128`、256Mi、CPU1、`inputs/skills/wiki` RO、`outputs/scratch` RW 及只读 bridge／当前 capability 的 UDS）、费用与取消逻辑、以及不改 broker（根分支已有 native 180s 单请求上限、echo 30s），不扩大任何工具、网络、预算或目录授权。
- **验证要求与当前状态**：候选已实现，类型构建与本地定向测试已通过；真实零供应商本地 planner 已验证原生项目指引加载和只读边界，供应商模型与飞书仍待独立验收。pure OS/probe 的 preflight 不含 bootstrap 且不制造假 persona；真实 native canary 须在无供应商费用下检验项目指引实际进入首请求、身份唯一且 SHA 正确，并实测对 `/work/AGENTS.md` 的写、删、`chmod` 均被拒绝；不得把普通 `prompt` 复述当作原生加载证明。

机制依据：[固定 Codex 0.172 配置 schema](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/config.schema.json)、[原生项目指引消息类型](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/core/src/context/user_instructions.rs)。

### 1.6 ACP UDS 短路径与清理隔离规范

#### 约束背景与变更边界
PR68 真 ACP smoke 因 `broker.sock` 置于 257-byte workspace 绝对路径，触发 Linux `AF_UNIX` bind 报 `path too long`，在供应商请求前即以 `not_started` 失败（未创建容器，0 dispatch、0 receipt、0 费用）。本 slice 仅修改 ACP executor 及新增 helper、测试与 module12，不改 broker、factory、bridge、用户 pack 与正式服务。既有契约不变：rootless UID `65534`、`network none`、只读 root、`caps=0`、NNP、UDS exact RO file mount；原生请求 `180s`、echo `30s` 及费用/取消契约不变。

#### 短路径 UDS 分配与目录分工
禁止将 socket 放入长 workspace，亦禁止直接放置于 world-writable `/tmp`。生产环境仅从固定 `/run/user/${当前非rootUID}` 起步，先校验其为 owner 等于当前 UID、精确 `0700`、canonical 且非 symlink 的目录，再 `mkdtemp` 创建当前 attempt 私有 `0700` 随机目录，其内固定 `broker.sock` 完整路径 UTF-8 长度须 `< 108`。`broker.sock` 的 `0666` 权限仅用于 subuid 访问，安全性由宿主父目录 `0700` 与 capability 鉴权共同保证。`receipts` 与 `session.claim` 继续落盘原持久 attempt 目录；该目录另存仅含当前短路径的私有 `socket-directory.json`，供未确认清理后的只读定位，不用于自动清理或重派。

#### 双确认清理与验收要求
仅当 `brokerClosed` 与 `containerClean` 双确认时，才删除本次创建的短 socket 目录；任一未确认或清理状态不可信，必须保留该目录并将 outcome 记为 `unknown`，严禁全局扫描或删除其他容器目录，且不得覆盖持久回执。无真实供应商费用的验收须覆盖：长 project 路径下真实 listen、capability 正反校验、完整回执仍写入长 stage 目录，以及双确认清理与不确认保留对照。正式供应商 smoke 须待新版本 CI 全绿后由维护者单独下达 GO，禁止自动重试。

### 1.7 ACP 私有输出预置权限目标规范

`4eec0e4` 真实 ACP smoke 已完成 5 回执及完整 `settled`/`usageProof`（`0.00371522` 美元），旧结算保留且不重放失败请求。已独立确定的权限缺陷在于 smoke 进程 `umask 022` 将 `writeFile(mode 0666)` 掩为 `0644` 且源码未显式 `chmod`，属独立权限缺陷：stage 遗留 `math.mjs`（44B，`uid 501:gid 1000`，`mode 0644`，`mtime` 早于 broker claim）在 `0777` 父目录下对容器 `UID 65534` 不可写；因回执仅记 `observed`、未存 `EACCES` 原文，不得声称看见模型实际报该错，不能据此先归因于 `maxRounds` 不足；已确认声明文件缺失导致 read-back 首个 `ENOENT`。

改动限 ACP executor、最小 staging helper、有意义 tests 及 module12，不改 broker、费用、sandbox 权限、供应商配置或正式服务。新 attempt 私有 `outputs` 须核对同一 fd／路径 inode 并保持既有路径边界，拒绝已有文件、符号链接及不安全路径；禁止依赖或修改全局 `process.umask`，须用 exclusive/no-follow 句柄按 `0600` 创建，写入后同 `fd` 显式 `chmod 0666`，并保持目录围栏与 `inputs`/`skills`/`wiki`/`role`/`sourcepack` 只读权限不变。

已通过 `umask 022/077` 单测及真实 rootless 固定 Node 容器对照：`UID 65534` 直接打开旧预置文件均得 `EACCES`，新机制均能原位改写、inode 保持、Node 测试 `2/2`；宿主／跨项目／符号链接／网络／只读负测和实际资源限制均保持。本轮零供应商结果不能补造旧模型工具错误原文。相对 PR71 的 stack PR、完整 `npm test`、CI/CD 及 native 候选 `build/check/full` 仍须逐项通过，方允许一次新真实 smoke（不自动重试、不抹账）。

---

### 跨 UID 只读文件的显式权限

`umask 077` 全量回归定位到实际 producer 缺陷：`stageAcpRoleBootstrap` 创建请求 `0444` 会落为 `0400`，输入／Skill 创建请求 `0644` 同样会落为 `0600`；容器 UID65534 无法读取 UID501 的这些文件。正式服务当前 `UMask=0002`，此缺陷不能通过降低只读断言或放宽生产门禁来掩盖。

三类内容统一经过私有 attempt 的安全新文件句柄：`O_EXCL | O_NOFOLLOW | O_NONBLOCK` 以 `0600` 创建、写入、同 fd 显式 `fchmod`、fsync，再核普通文件／单链接／inode／字节 SHA。AGENTS 固定 `0444`，inputs 和 skills 固定 `0644`。私有祖先保持 `0700`；模型仍只能经既有精确 RO bind 读取，不能写／chmod／删除。禁止修改全局 umask、真实源文件、outputs 的 `0666`、bridge 的 `0444`、目录／网络／费用／取消门禁或已有签名与数据库。

回归覆盖父 stage 归属与越界、符号链接／已有目标拒绝、源内容／权限不变，以及 `022/077` 下三种 producer 的精确 mode 与 SHA；两种 mask 均须全量通过，并用实际固定 rootless UID65534 容器读取三类内容、验证 RO 写／chmod／unlink 与宿主源访问拒绝及资源清理。原生初始化／title 扩展保持 0 供应商、0 broker 拒绝，不把纯权限预检冒充真实模型链。候选定向 20/20，host 全量 `022` 与 `077` 分别 681/681、类型和空白检查通过。固定 rootless UID65534 在两种 mask 下实际核对三类 SHA、9 项 RO 修改拒绝、宿主源不变；native 初始化／鉴权／新会话／title echo 均通过，未发 prompt，0 请求／0 拒绝，容器与短 socket 回收已确认。原生全量、CI/CD 与正式模型链仍分别核实。

### 同会话有界产物补全

P19 的 ACP 真实重试已完成 4 张完整供应商回执、费用 `0.00577655`，原生返回 `end_turn`，但隔离输出仅有 `tests/server.test.mjs`，两个 app 声明文件缺失；原适配器停止容器后首个 `lstat` 返回 ENOENT。SDK 2.12.0 的 `PromptResponse.stopReason` 只描述一个 prompt turn 的结束，不证明任务产物齐全。原账与失败草稿保留，不能据此猜测未持久化的原生消息或自动重放旧 attempt。

在同一 container／session／durable attempt／broker 内最多执行 3 次 `session.prompt`。每次仅 `end_turn` 且无权限违反时，在原生空闲阶段用现有有界、nofollow 读取器逐项检查声明输出；仅 ENOENT 可列为缺失，非法链接／编码／超限／变化立即失败。缺失时用固定反馈列出声明 artifact id 和 `/work/outputs/` 路径，不改业务要求，不清空已存在文件。第 3 turn 后仍缺失以 `ACP_OUTPUT_REQUIRED` 失败，不发布。

第 2／3 turn 前必须重核取消／总期限与完整 durable 账本：已发请求全有完整合法回执、无 unknown／terminal error，父 broker 当前未关闭／忙碌／熔断且仍有实际请求数及下一请求 reserve 余额。任何未知、终止、预算／请求耗尽或 stop 都不得续发。任何 broker 拒绝（含未产生费用的模型／schema／路由拒绝）都阻止该 turn 验收与后续 prompt，healthy 检查及紧邻续发门禁均须复核 `lastRejection`。所有 turn 共用原 24 请求／`$0.30`／4096 output 与 180s 单请求硬界；沿用 ACP 默认 300s 总期限与节点更紧限制，不扩成 600s。全齐后仍先停止和双端确认，再安全重读所有产物、校验 no-op baseline；Workflow 的独立 fresh Docker 测试、审计和发布不变。

固定 codex-acp 2.12.1 的 `TitleGenerator` 在首 turn 后自动使用硬编码 `gpt-5.6-luna`；本平台不允许该辅助模型。固定 codex-acp 2.12.1 已实现的 title 扩展 `session/set_title` 在此 core 内确认显式标题后调用 `markExistingTitle`，可在主任务前阻止自动生成。接口分层依据为随 SDK 2.12.0 发布的 `MIGRATION_STABLE_UNSTABLE.md`。该方法不属于默认 stable 导出；仅经 stable client 已有 generic RPC overload 调用这一锁定 core 的 metadata 扩展并校验回包，不全局启用其它 unstable 能力。生产在 `session.new` 后、首 prompt 前设置可信 `CrewOS ${role.id}` 标题并严格核 echo，不带需求／附件；失败以稳定前置码拒绝，不能放宽原 `gpt-6-luna` 路由。原未设置标题的零供应商探针留下 `ACP_BROKER_MODEL_DENIED`，保留为严格拒绝反例；新门禁须另测无任何拒绝。

可观测性只投影官方 `tool_call_update` 的固定状态枚举及阶段计数、prompt 序号、调用 ID 的 SHA；不保存 title/name/content/locations/rawInput/rawOutput、原生正文或参数；最多 32 个 ID，取消或违反围栏后不再投影新事件。外层 completed 不等于其内部 Node 测试成功。回归须证明同 session 补齐、3 turn 硬限、非法文件不补全、stop 竞态及全部费用／reserve／unknown／terminal 边界零续发；供应商调用与负责人真实链须另行授权。当前候选定向 28/28、全量 `npm test` 676/676、类型与空白检查通过；实际固定 Linux 原生会话在零供应商本地 planner 下完成两 turn、3 产物与 Node 2/2，4 张本地完整回执、拒绝 0／unknown 0，停止后重读与容器／短 socket 清理通过。这不等于供应商模型或正式飞书完整链已验收。

### P-0019 Broker 拒绝诊断与请求大小候选

P-0019 的 `implement_app` 又有两次真实 ACP 尝试以外层 `ACP_BROKER_REJECTED` 失败；分别结算 `$0.00627071`、`$0.00440125`，项目累计已确认费用 `$0.04184042`。完整供应商回执和结算只证明这两次请求的账，app 三文件与独立 fresh Docker 测试仍未完成。该外层错误未保留足够证据判定具体拒绝原因：原生产 ACP 配置的每请求上限为 `128 KiB`，broker 已支持的 native 硬上限为 `256 KiB`；请求超过 `128 KiB` 仍只是待验证假设。

本分支候选已将生产 ACP 的 `maxRequestBytes` 调至既有 `256 KiB` 硬上限，并按新上限在供应商派发前重新核算每请求 reserve。保留 24 次请求、总预算 `$0.30`、4096 output tokens、总期限与单请求期限、未知费用禁重派、无 web／外网、UID 65534 外层隔离和全部工具／目录围栏。broker 拒绝仅投影白名单内稳定拒绝码；若已读取请求体，同时记录实际观察到的字节数，上限截为 `256 KiB + 1`，不信任 `Content-Length` 代替实收字节。与 attempt ID 关联的持久事件记录首次拒绝码和有界实收字节；只有 broker 拒绝本身是主失败时，拒绝码才写入原有 `runtime_attempts.error_code`，不覆盖独立的账本、产物或取消失败。诊断在停止清理前取样，避免后续拒绝或清理阶段覆盖原码。跨重启可核对；不记录正文、提示词、工具参数、请求／响应原文、路径、鉴权头或凭据，也不制造供应商 usage 回执。没有字节证据的拒绝不补猜大小。

本地 harness 已覆盖：`128 KiB < 请求字节数 <= 256 KiB` 且编码后仍在上限内的请求到达固定本地上游并留完整回执；`> 256 KiB` 返回稳定 `ACP_BROKER_BODY_TOO_LARGE`，上游调用、`markDispatched` 与供应商 intent 均为零，持久事件保留拒绝码与有界实收字节数，attempt 错误码与其一致。reserve 随 256 KiB 增加、24 次／`$0.30` 门禁及无 body 证据时不补造字节数亦有回归。独立失败码不会被较早的 broker 拒绝覆盖。定向测试 `38/38`、host 全量 `npm test` `684/684` 已通过。PR82 已在 guest 受控部署并保持原数据字节摘要；P-0019 的真实 `/retry` 进入了 ACP 原生工具循环，后因第 18 条供应商请求在本地期限外才收束而留下未知终账，详见下节。

### P-0019 超时后的供应商终账核对（人工核账候选）

17:32 的真实 `/retry` 已让 ACP 使用三文件工具并完成 17 条供应商请求；第 18 条在 300 秒本地期限后留下 `started/unknown`，原 attempt 和本地回执须原样保留。官方 OpenCode 控制台同会话筛选显示恰好 18 条请求；第 17 条原始 JSON 的精确费用 `$0.00050667`、输出 107 token、缓存读取 36,924 token 与本地完整回执一致。第 18 条是最后一条，官方原始 JSON 记录 `cancelled/inference_failed`、精确费用 `$0.00047561`，在本地终止后结束；该供应商日志没有本地 request ID，因此以会话推导、唯一缺口、时间顺序和第 17 条锚点组成可审计对应关系，不能称逐请求 ID 直接匹配。

该证据只可用于 [持久工作流的人工核账契约](08-durable-workflow.md#未知费用的人工核账契约已实现p-0019-已一次性补记)：另记供应商终账和费用，不把原 `unknown` 或私有回执改成 broker `settled`。以上为当时待办；随后核账 CLI、一次性真实补记、负责人飞书 `/retry` 与五角色链均已完成，见[原生链验收](../archive/acceptance/2026-12-04-native-agent-wiki-acp-live.md)和[ACP 急停/核账](../archive/acceptance/2026-12-04-acp-live-stop.md)。供应商 JSON 仍不得放入公开事件、仓库或 Web 展示。

### 零供应商预检与正式 bridge 一致性

旧 G1 脚本直接将源码中的 bridge 只读挂给 UID 65534；正式可信源保持 `0600` 时，容器无法读取，导致预检在 OS probe 退出。预检须在私有 `0700` stage 内调用现有 `stageAcpBridge`，核出独立 `0444`、同 SHA 的副本，并只挂载该副本；源文件的 mode、字节与 inode 不变。G1 的网络、只读目录、宿主边界和资源限制断言保持，native-tools 预检仍先执行 G1。用真实 Linux rootless UID 65534、可信 `0600` 源和零供应商请求复验，检查清理与容器归零。

旧 echo-only `--fixture` 使用的 broker schema 不包含当前 Codex CodeMode 的工具目录，不能作为本次原生工具门禁；当前门禁采用 capture 后人工核对的固定本地 policy，再运行 native-tools 夹具，不自动批准捕获目录。PR82 私有 guest 候选以源 bridge `0600` 实测：G1 UID65534 隔离断言全通过、0 供应商请求且清理确认；fresh capture 的三个 namespace SHA 与生产固定值一致，人工核对后私有 `fixture-only` policy 跑通本地 planner 的 2 次完整 broker 回执、4 条原生命令、Node 2/2、22 项边界负测、unknown 0 和资源清理。这仍不证明正式供应商请求或飞书工作流。

### 私有 bridge 的跨 UID 只读副本

正式 P19 首次 `implement_app` 在任何供应商请求前失败：attempt 为 `not_started`、无 `dispatched_at` 与回执、费用 0。正式可信 bridge 源文件为 UID501 的 `0600`，而原 launcher 将它直接只读挂载给 UID65534；固定无网、非 root 容器实测读取返回 `EACCES`，该次容器启动后 exit1 并回收。来源权限不能靠宿主可读或只读挂载本身推断为容器可读。

父进程须在每次 `0700` 私有 attempt 内，按安全文件句柄读取可信 bridge（拒 symlink、非普通文件、多硬链接、可写不可信权限、路径替换与超限），以 `O_EXCL | O_NOFOLLOW` 新建独立副本，显式 `fchmod(0444)`、fsync 并核 inode/nlink/字节 SHA。生产 launcher 只把该已核 SHA 的副本作为单文件 RO bind；源文件保持原 `0600`，不 chmod 正式源、inputs/skills/wiki 或宿主父目录，不复制 `.env`、API key、DB/HMAC。容器 UID、无网、只读 root、工具与预算均不改变。

回归需覆盖 `umask 022/077`、源 `0600` 不变、副本精确 `0444` 与同 SHA、重复目标/链接/替换/超限拒绝；再用真实 UID65534 固定容器对照旧源 `EACCES` 与新副本可读及 bridge 零供应商启动，核 RO 写/删/chmod 拒绝、输入与宿主边界、清理。启动阶段只能记录稳定枚举诊断，不输出原始 stderr/stdout、提示词或凭据；保留 P19 的原零费用失败记录，真实模型须另经负责人明确重试。候选已通过本地定向 22/22、全量 `npm test` 666/666 与类型检查；真实 UID65534 在 umask022/077 下均完成旧源 EACCES 对照、新副本 initialize／authenticate／session.new（未发 prompt、0 供应商）、只读／宿主／网络负测和容器／短 socket 目录回收。CI/CD 与正式负责人重试仍待验。

## 2. 候选实现与真实验证（Guest 私有 Candidate）

- **G0 · 依赖与宿主环境**：锁定 `@agentclientprotocol/sdk` `2.12.0`、`codex-acp` `2.12.1`、`@openai/codex` `0.172.0`（Linux arm64 native `0.172.0-linux-arm64`）；最小独立 `runtime-prefix`（26 packages）已解决依赖就绪。宿主为 Node `24.17`、UID 501 rootless Docker `29.10.1`、`cgroup2`/`systemd`（Landlock ABI 8 不等于 Codex 已施加隔离）。
- **G1 · OS 隔离负测（已通过，可写核验）**：
  - 容器实测以 `uid 65534` 运行，生效 `network none`、RO root、`capEff=0`、`noNewPriv=1`、`memory.max=268435456`、`pids=128`、`cpu.max=100000 100000`，未挂 DB/`env`/HMAC/`home`/Docker socket。
  - `inputs/`、`skills/`、`wiki/` 实际读成功写拒；`outputs/`、`scratch/` 实际读写成功；宿主合成文件、符号链接（`symlink`）、派生子进程读写及公网/其他 loopback 访问均被拒绝。
  - 容器 `65534` 经 loopback -> 当前 UDS 访问父 broker 返回 `401`（socket `666`、宿主 parent 目录 `700`）；清理核实通过。
- **G2 · 本地夹具协议贯通（已通过）**：在 G1 同款隔离容器内真实启动 Codex ACP 完成 `initialize(protocol 1)` → `gateway authenticate` → `session/new` → `prompt/end_turn`（父 broker 上游以本地固定 Responses planner 夹具替代），严格返回 `ACP_OK`、1 次本地 broker 请求、0 真实供应商 / 0 工具 / 0 权限请求，清理核实通过。
- **原生工具本地 planner（已通过）**：固定已审的 functions/clock/collaboration 目录三 SHA，实际 `functions.exec` 调用4条 native exec，读取只读 Skill/Wiki/input、写40后改42，Node `--test` 实跑2/2，同源SHA核对；18项 host/cross-project/symlink/readonly/网络负测全通过。PID peak76，说明原64不足且128足够本夹具；内存保持256 MiB、1 CPU。所有供应商调用为0，两个本地broker请求完整、unknown0，容器回收已核。目录仍包含协作与问询，不能称仅exec/wait；实际 MCP 资源／模板发现均为空，inner ALL_TOOLS 为11项且无连接专属外链目录。另测最小 fork-none child 的首请求被固定schema前置拒绝，parent3请求完整、child0转发、容器已清理；这只证明该路径 fail-closed，不是子Agent功能验收，本轮不扩大授权。活动取消及供应商仍待独立验收。
- **原生角色本体（零供应商已通过）**：父进程从单角色三份源文生成只读 `/work/AGENTS.md`，首个真实 Codex 请求独立 `# AGENTS.md instructions for /work` 片段包含完整生成内容与三项 canary，wire role 为 `user`；来源文件 SHA 一致，原生工具读成功、写／chmod／unlink 均拒绝。原工具夹具 Node `2/2`、22 项边界布尔检查均通过，2 条本地 planner 回执完整、unknown 0、容器清理已核；这不代表供应商角色遵循能力或飞书已验收。
- **短 UDS（零供应商已通过）**：Linux UID501 固定 `/run/user/501` 私有目录分配的 socket 为43字节，长持久 stage 的原 socket 路径为297字节；实际 bind 和坏cap401／好cap200已通过（上游仅为本地固定响应）。UID65534 容器只读挂载这一文件后实收401，实际 PID128／内存256MiB／CPU1／CapEff0／NNP1已核。单端不确认保留目录、双端确认只删除当前短目录；长stage的claim与完整回执保留。未新增真实供应商请求。
- **Preflight 复现命令**（于 Linux 私有 candidate 根目录执行）：
  - G1 OS 负测：`CREWOS_ACP_NODE_MODULES=<独立runtime>/node_modules node scripts/acp-linux-preflight.mjs --os-only`
  - 当前原生工具目录捕获：`CREWOS_ACP_NODE_MODULES=<独立runtime>/node_modules node scripts/acp-linux-native-tools-preflight.mjs --capture-policy`。捕获件不自动获得执行权限。
  - 人工核对并准备本地 `fixture-only` policy 后：`CREWOS_ACP_NODE_MODULES=<独立runtime>/node_modules node scripts/acp-linux-native-tools-preflight.mjs --policy-file=<已核本地policy绝对路径>`。

---

## 3. 验证边界与精确待验

> **验收红线**：严禁将 G1/G2 局部预检当作真实供应商模型、原生工具循环或整模块已完成。

| 验证域 | 当前状态 | 精确待验缺口与准出条件 |
| :--- | :--- | :--- |
| **G0–G2 依赖、OS 隔离与夹具握手** | **已通过** | 仅覆盖私有 candidate 本地夹具闭环，不涉及正式 env/主库/Bot |
| **共享 Attempt 与 Context 整合** | **待验** | 与 `DurableRuntimeExecutor`（claim/`markDispatched`）及 `external-role-context`/`assertChanged` 真实联调 |
| **原生工具／供应商 planner** | **本地 planner 已通过，供应商待验** | 固定 catalog 下实际4条 exec：目录取证、读写、修改／Node测试、18项负测；Node `2/2`、源SHA与工具回执一致。真实供应商仍须独立放行 |
| **活动取消与跨重启恢复** | **待验** | 运行中 ACP 取消 + 容器强制回收、跨重启及中断 `unknown` 禁重派实测 |
| **真实供应商与计费核对** | **待验** | 单独放行后验证 `usage.opencode.list_cost`、`usageProof` 完整回执与缺费 `unknown` 语义 |
| **飞书通道与 Workflow 发布** | **待验** | 飞书生产通道接入，以及 Workflow 独立 fresh 无网 Docker 测试与发布验收 |

外部原生模型请求采用与现有 Go 执行器一致的 180 秒单次等待上限；无供应商 echo 预检仍为 30 秒。节点总时长与负责人取消信号继续优先生效，延长单次等待不能延缓主动停止或扩大请求数、token 与费用上限。
