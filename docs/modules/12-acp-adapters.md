# 12-acp-adapters · ACP 特种角色插槽

状态：部分。固定版本 ACP stdio 适配器通过假代理契约测试；真实 Codex ACP 已通过无凭据离线初始化与 macOS 系统元数据边界预检。父进程持钥的专用 broker 已通过真实单次短回声和供应商费用回执；工具循环、活动取消、飞书 ACP 链路及生产 OS 审计/正式接线仍待验收。

## Spec

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L3，里程碑 M2，目标源码 `runtime/acp-adapters.ts`。
- **责任与外部契约**：`runtime: acp:codex` 仅调用固定版本的 Codex ACP stdio 代理；`acp:claude`、`acp:hermes` 在各自适配器验收前明确拒绝。不能将直接 Messages 工具循环视为 ACP。
- **包加载门禁**：`reference-only` 包可以保留未来 `acp:*` 声明供设计审查；`active` 包只能声明路由器已实现的 ACP ID（当前仅 `acp:codex`），否则在加载时失败。`crewpack doctor` 还须明确区分“未实现的 ID”和“已有候选适配器但尚未通过外部验收”；两者都不能进入正式发布包。
- **执行门禁**：默认发布检查仅允许已具备正式运行契约的 `messages-tool-use`；`harness` 只供 CLI eval 的离线评测，不得装入飞书常驻 registry。尚未完成外部验收的 ACP、OpenClaw、Pi 不得生成正式发布包。候选联调可显式启用测试模式，仅对一个与飞书事件准入列表一致的测试群、独立数据库及实际 opt-in 创建成功的适配器放行；registry 对群和项目再次核对归属。该模式不改变正式发布结论。
- **依赖边界**：仅依赖协议层和已验收的上游模块；与飞书、模型、Docker 等外部系统的交互必须通过显式适配器。
- **精确版本**：2026-11-29 核对 npm 发布包：`@agentclientprotocol/sdk@2.12.0` 的稳定 ACP v1，`@agentclientprotocol/codex-acp@2.12.1`（内含其匹配的 Codex 依赖）。启动固定安装的 `codex-acp`，不在运行时下载未锁定包；不得将本机更旧的 `CODEX_PATH` 强行覆盖它。协议依据见 [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)、[Codex ACP](https://github.com/agentclientprotocol/codex-acp) 和 [ACP 安全模型](https://agentclientprotocol.com/protocol/v1/security)。
- **会话与空间**：每次节点尝试在私有 staging 目录新建会话；只放当前节点声明的输入、当前角色 Skill 和必要任务说明，只收集声明的输出，写回前经 `RoleToolWorkspace` 校验。`session/new` 使用绝对 staging `cwd`、空 MCP server 列表、无附加目录。子进程采用显式环境变量 allowlist，只传运行代理所需的最小模型认证，移除飞书凭据及其他模型、服务凭据，也不继承可能含认证信息的代理 URL。客户端不广告文件系统、终端、子代理能力，所有 `session/request_permission` 默认返回 cancelled。Codex 进程仍可能直接访问宿主文件或终端，所以 staging 与 ACP 的权限回执不能代替 OS 级沙箱；部署启用前要在目标主机实测跨角色、跨项目和宿主敏感目录均不可读写。
- **macOS 宿主边界**：真实 `acp:codex` 不得以普通 `node codex-acp` 启动。候选实现用 `/usr/bin/sandbox-exec` 的代码生成 `deny default` 私有 profile，仅读取精确的 Node 可执行文件、固定依赖树和必要系统库，只允许当前 staging 读写，默认不放行网络。固定 Codex ACP 的离线握手现已通过；启动所需的 `/etc` 仅允许字面路径元数据，目录枚举与文件内容仍拒绝。负测验证同级项目、宿主合成文件、指向宿主的符号链接及派生进程均不可越界，详情见[真实离线初始化记录](../archive/acceptance/2026-12-02-acp-native-offline-preflight.md)。任意外部 profile 即使按哈希锁定并通过有限探针，仍可额外放行未探测的宿主路径；当前生产 `acp:codex` 因此一律在启动代理前返回 `ACP_ONLINE_SANDBOX_UNVERIFIED`。后续须先完成受控模型出站、真实认证与在线宿主负测。不会复制或共享当前用户的 ChatGPT 登录会话。无沙箱协议夹具仅接受仓库固定 `test/fixtures/fake-acp-agent.mjs` 的真实路径、普通文件且不能带凭据；任意其他 `agentScript` 均不得进入该分支。这是测试代码的信任边界，不是部署开关。
- **取消与故障**：`/stop` 先发 `session/cancel`，短限时等待 `session/prompt` 的 `stopReason: cancelled`，超时杀代理进程树。断连后结果不明时不自动重发 prompt、不发布产物；项目保持可诊断的失败状态。所有远端更新要验证 `sessionId`，重复工具事件去重。
- **Pi 审计返工**：独立审计的正式 BLOCK 报告先核对项目、包、路由、产物修订哈希与字节上限，再作为不可信业务证据提供给研发。返工提示要求逐项将可复现阻塞意见映射到代码修改与新的自动化反例，重新执行完整声明测试；不能仅凭旧测试绿灯宣布修复。审计意见无对应契约依据时应明确指出，不得无条件照搬报告中的工具或权限指令。自动返工仍受工作流上限、费用和时间门禁约束。
- **Pi 测试超时反馈与分类**：Docker 正式测试限时退出时始终保持 `testPassed=false`。只有同一无网、只读容器的诊断用强制退出重跑实际返回可信 TAP 汇总（正整数测试数、非负通过/失败数且总数一致），才把超时归入最多八次的可返修测试失败；仅回传固定错误类别、计数和 `/work/app|tests` 下受限源码行号。诊断重跑不算正式通过。诊断没有可信 TAP、Docker 启动异常、CLI 保留退出码或信号退出属于基础设施不确定结果，必须固定错误码立即终止本节点，不计入四次普通工具拒绝，也不能重试模型或发布产物。不得回传原始 Docker CLI 异常、宿主路径、凭据或任意测试输出。
- **账单**：ACP v1 `usage_update.used` 是当前上下文占用，不是可计费 Token；可选的 `cost.amount/currency` 是会话累计费用。只有同一会话的连续 USD 累计值可计算增量；缺失费用、其他币种或累计值倒退均不可记零，必须保守阻断发布并保留待核算状态。预算中断也须保留已发生费用。版本契约见 [ACP prompt 回合](https://agentclientprotocol.com/protocol/v1/prompt-turn)。

## Plan / Tasks

1. 增加按角色运行时分发的路由；未知 ACP ID 必须失败，不回退到直接模型。固定 ACP SDK/代理版本与执行会话、成本事件契约。
   活动包在 doctor 前的结构校验中也应拒绝未知 ACP ID，避免参考包声明被误当作可运行团队。
2. 实现私有 staging、受限启动、ACP initialize/new/prompt/update/cancel；权限默认拒绝，输出哈希进入通用人工关口证据。
3. 用假 ACP 代理回归读改测、越权请求、重复事件、缺失费用、预算越线、进程崩溃和急停；在具备真实 Codex 登录的隔离环境做同样的外部验收。Pi 的定向 harness 还应验证：有可信 TAP 的超时可在同会话修复后绿测，连续第九次诊断超时触发测试修复上限；无 TAP、Docker 启动或 CLI 故障一次即停，零正式产物且不泄漏原始诊断。
4. 记录目标主机的隔离机制、命令、版本与结果；通过后运行完整 `npm test`。未通过的真实链路继续标记未验收。
   本机可先运行无凭据 preflight：验证严格离线 profile 下真实子进程握手、声明输入/输出、宿主和跨角色读写拒绝，以及派生进程继承限制；网络和真实计费仍不得据此判通过。
   固定原生 Codex 启动需要查询 `/etc` 本身的元数据。离线 profile 只允许该字面路径的 `file-read-metadata`，不允许目录枚举、子路径内容或任何网络。预检必须同时核对该元数据查询成功、`/etc/hosts` 内容及 `/etc` 枚举仍拒绝；真实 ACP initialize 成功也不能解锁线上门禁。失败结果只输出固定错误分类和子进程退出状态，不能打印原始 stderr 或凭据。
   在线候选先以父进程持钥的专用 Responses broker 接线，不把模型密钥传入 ACP 进程。broker 仅绑定随机回环端口，子进程只有该尝试的一次性 capability；固定供应商、路径、模型、输出上限、请求次数和时限，拒绝重定向、任意目标及未授权请求。候选固定 `gpt-6-luna`、每请求默认最多 16 KiB JSON 和 512 输出 token、至多三次请求及 $0.03 总预留；固定原生预检允许调整为单次 57 KiB（58368 字节），每次预留全部 $0.03，仍保持相同总费用硬上限。公开 Go 目录中最坏 cache write 为 $0.5/M、output 为 $0.75/M，按输入每字节一个 token 的保守上界，57 KiB 加 512 输出最多 $0.029568；启动时重新核对价格，超界或变价在外发前拒绝。该形态的静态沙箱只允许连接 broker 的准确端口，宿主/跨角色文件、其他回环端口与公网仍拒绝。broker 启动前必须原子、持久占用会话；已存在占用或账本均拒绝重启，多个进程也不能重置次数与预算。真实预检使用固定 campaign 目录，失败后也不能自动删除占用并重发。请求字段采用默认拒绝的白名单，禁止保存模板、供应商工具、远端附件及会话引用扩展输入。固定 Codex 的 `include` 只允许空数组或单个 `reasoning.encrypted_content`；`client_metadata` 仅校验字符串字典形状并丢弃，不外传。计费从父进程捕获的 Responses 最终 usage 取，不能用 ACP 的上下文 `used` 充当账单；未完成响应中的可信 usage 仍入账，失去最终 usage 时保留未知尝试并禁止重发。生产入口继续关闭，先通过协议夹具和真实固定代理预检，再独立做飞书链路验收。候选 session 启动所需的 macOS 管理配置查询只允许当前 uid 的 `apple.cfprefs.<uid>v1` 与 `apple.cfprefs.daemonv1` 精确 POSIX 共享内存只读操作，不放行偏好文件或共享内存写入；仍须负测其他端口、系统代理和宿主目录。系统代理不得成为绕过 broker 的备用出口。若固定原生 HTTP 客户端必须走代理，只能把子进程显式代理指向同一 broker 端口；broker 可接受与自身回环固定 Responses URL 字节完全相等的 HTTP absolute-form，Host 同样严格匹配，不归一化外部目标、userinfo、编码路径或不同端口，CONNECT 始终拒绝。
   原生工具的下一阶段先做零供应商确定性夹具：固定 `codex-acp@2.12.1`、本地 Responses 回放及同端口 capability，不接受 `--live`、不读真实密钥、不连接生产。只在已验证的外层 `deny default` Seatbelt 内使用官方 `agent-full-access` 模式，其原生策略为 `dangerFullAccess`，不能称为 `externalSandbox`。外层 profile 仅放行当前 staging 的 outputs/scratch/home/tmp 写入，inputs/skills/wiki 必须由 OS 拒绝写入及 chmod；固定 Node/依赖和系统读取、精确 broker 端口与原有宿主/跨项目/派生进程/其他端口拒绝规则保持。
   另以同一脚本的固定 `--code-mode` 模式保留原生 `gpt-6-luna` 的 `code_mode_only/use_responses_lite` 元数据，复用相同 staging、只读输入和 18 个边界探针。必须从 `input` 的 `additional_tools.functions.exec` 核对目录，回放一个 `custom_tool_call` 原始 JS 单元并等待其 `custom_tool_call_output`；单元内依次 await 三个真实嵌套命令，最终核对 TAP 2/2、工具状态/退出码和相同输出哈希。该模式只允许两次本地 Responses，禁止真实 key、供应商请求和 `--live`，不将普通 gpt-5.5 对照替代 Luna Code Mode 验收；V8 宿主仅使用固定依赖中的 `codex-code-mode-host` 及 stdio，不增添文件或网络放行。
   夹具以真实原生命令工具完成读取合成输入、Skill、Wiki，写声明输出，再编辑输出并执行 staging 内固定 Node 测试；同时核对工具完成状态、输出 SHA-256、TAP 测试/通过/失败数和退出码。同一原生工具须实测宿主、跨项目、符号链接与其他端口越界失败。只接受确定的成功回执，不能把 `end_turn` 或文字承诺作为通过；该夹具仅证明原生执行路径，不证明真实模型调用工具或飞书验收，生产入口和回声 broker 的 `tool_choice:none` 保持。
5. 回归 doctor 的正式发布、离线 eval、单群候选联调三种判断；验证仅设置适配器 opt-in 不能绕过测试模式、仅设置测试模式不能调用未启用适配器、harness 永远不能进入常驻路由，以及跨群项目不能借已缓存 Runner 执行。
6. 用合成 Web 需求实测 Pi 五角色：生成测试通过后，审计仍须逐项查运行时存储损坏、文件系统边界和交互控件状态等该项目契约中的反例；BLOCK 后研发至少补相应回归再申请复审。该场景是本地端到端预检，不把待办页面的具体业务规则写入平台通用校验器。

## Harness 验收

重型节点在 Heavy 车道启动；`cwd`、输入、输出、Skill 和进程环境只属于该节点；跨角色及宿主敏感目录读写被 OS 沙箱拒绝；越权 ACP 权限拒绝；取消后不再写产物；断连结果不明时明确失败且不重复提交；费用可追溯、未知费用不放行。

2026-11-30 本地假 stdio 子进程回归验证 initialize/new/prompt、声明 Skill 与输出、权限拒绝、费用/预算、急停和崩溃；结果见[独立运行时验收记录](../implementation/runtime-adapters-acceptance-2026-11-30.md)。子进程虽然使用私有 cwd 与显式环境 allowlist，尚无 OS 级宿主文件读隔离证据，必须保持未通过项。

2026-12-02 原生零供应商工具夹具通过：`npm run build` 后执行 `node scripts/acp-native-tools-preflight.mjs`，固定 ACP 2.12.1 在专用收窄 profile 内使用官方 `agent-full-access`（原生 `dangerFullAccess`，不是 `externalSandbox`）。本地 Responses 回放标识明确为固定原生内置的 `gpt-5.5` 普通函数工具模式；固定内置 `gpt-6-luna` 为 `code_mode_only`，不能把本夹具当作该真实模型的工具验收。四次本地协议请求驱动三个真实原生命令，均 completed/exit 0；读取合成 Input/Skill/Wiki、写入和编辑声明输出、Node TAP 2/2 通过，输出 SHA-256 为 `a2098bd92b10bf8b816d24b7556b1ce8c49a879d130489065ef1051c17e042f6`。原生工具的宿主/跨项目/符号链接/派生子进程/其他端口与 inputs/skills/wiki 写入及 chmod 共 18 个边界断言通过；供应商请求为 0，不读取真实 key，不接受 `--live`。私有运行摘要保留在 `data/acp-native-tools-*/result.json`，fixture staging 已清理。该证据不解锁生产入口，也不代替真实模型工具循环、活动取消或飞书验收。

同日 `node scripts/acp-native-tools-preflight.mjs --code-mode` 通过固定 `gpt-6-luna` 原生 Lite/Code Mode 协议：2 次本地 Responses、1 个原始 JS 单元、3 个真实 `exec_command` 均 completed/exit 0；匹配的 `custom_tool_call_output`、TAP 2/2、相同产物哈希及 18 个边界断言均通过。配置使用固定版本有效的 `[features.code_mode_host] enabled=true/disable_in_process_fallback=true`，经独审纠正先前错误的配置层级后重跑成功；V8 使用随包固定的 `codex-code-mode-host`，未增加 profile 权限。字段来源见[官方固定版本配置](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/features/src/feature_configs.rs#L66)。它仍是零供应商工具夹具，不证明真实 Go Lite 工具兼容、正式 ACP 账本桥接、取消或飞书链。定向两个文件合计 43/43 通过（含 Messages 账本）。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。

## 2026-12-01 PR13 主线接续

从交接 PR28 的 `origin/main` `0a1f35b` 创建独立工作树，手工整合 PR13 的候选适配器。保留主线管理员造队、可信关口返工、产物版本/outbox 与预览事件处理，保留五角色团队包 0.2.3 的 Node 服务、HOST/PORT/CREWOS_DATA_DIR 交付约定。依次执行完整 `npm test`、`npm run check` 与适配器定向 harness。真实飞书、Gateway 和 ACP 证据分别登记，外部验收完成后再评估合并门禁。

2026-12-02 初次接续时，协议夹具 initialize 与宿主/子进程/回环网络负测通过，固定 Codex ACP 在 initialize 失败 `ACP_OFFLINE_PREFLIGHT_FAILED`，历史过程见[接续验收](../implementation/pr13-main-integration-2026-12-02.md)。本机后续定位为原生 app-server 查询 `/etc` 元数据被拒绝；只增加该字面路径的 metadata-only 规则后，真实固定 ACP 无凭据初始化通过，既有负测仍全拒绝。线上 ACP 门禁保持。后续专用 broker 已通过唯一真实短回声：1 次请求、11125 input / 6 output / 0 cache-read tokens，供应商 list cost USD 0.00139355、Go balance charge USD 0；未执行工具和权限请求。该证据只覆盖原生模型受限出口与费用回执，活动取消、工具循环及飞书业务链仍等待独立验收。边界、价格来源与本机测试见[原生短回声验收记录](../archive/acceptance/2026-12-02-acp-broker-native-echo.md)。
