# 独立运行时适配器验收记录（2026-11-30）

本记录区分协议夹具、真实 SDK 初始化与真实外部运行。离线测试使用临时 SQLite 和工作区；Pi 飞书候选联调使用独立数据库，切换长连接时主线服务暂停，结束后主线单进程恢复。

| 路径 | 已取得证据 | 尚未验收 |
| --- | --- | --- |
| ACP `acp:codex` | 固定 `@agentclientprotocol/sdk@2.12.0`、`codex-acp@2.12.1`；本地假 ACP stdio 子进程覆盖握手、声明 Skill/输出、权限拒绝、预算、取消、崩溃。 | 真实 Codex ACP 登录；目标主机 OS 级宿主文件只读隔离、跨角色/项目阻断。当前私有 cwd 与环境 allowlist 不能替代 OS 沙箱。 |
| OpenClaw Gateway | 固定 `@openclaw/gateway-client@2026.11.12`；假 Gateway 覆盖一次派发、`agent.wait` 超时续等、session 文件哈希/归属、费用缺失、预算、急停、重启沿用原 run 与 token 基线、未知结果不重派。 | 真实 Gateway 握手、设备配对、五角色 session 沙箱、断线重连、远端停止及账单对账。本机没有可用 Gateway。 |
| Pi SDK | 固定 `@earendil-works/pi-coding-agent@1.7.0`；真实 SDK 在私有目录无网络初始化，只激活声明工具，宿主 Skill 与上下文为零；假会话覆盖读改写、题目格式修正、越权、费用缺失、预算、急停。飞书测试群双角色候选链路经一次失败修复及原话题重试后完成，见下节。 | 真实模型五角色全流程、Docker 测试节点与主线常驻服务生产运行。 |

## Pi 真实模型首节点预检

运行 `npm run build` 后，以已有 `MODEL_*` 环境执行 `node --env-file=/absolute/path/to/.env.local scripts/pi-agent-live-preflight.mjs`。脚本只接受 OpenCode Go 端点，创建合成的会议室预约需求，复制两角色团队包到系统临时目录，将首角色运行时改为 `pi`，结束后删除临时文件。终端只打印工具名、轮数、模型 ID、费用、checkpoint 数和产物哈希；不打印密钥、模型原始响应或需求正文。

真实 `opencode-go/gpt-6-luna` 两次独立通过，分别在 7 轮和 6 轮中调用 `load_skill`、`write_file`、`submit_questions`，最终进入 `waiting_gate`；费用分别为 `$0.00215576` 和 `$0.00151921`，每次 `step_checkpoints=1`，`scope_brief` 和 `clarify_questions` 均有非空 SHA256 证据，问题数组满足最多三题的约束。该费用在模型未回传实收账单时使用 [已核实单价兜底](../modules/06-model-proxy.md)，服务商账单仍是最终口径。

首次预检暴露三项真实模型差异：澄清题格式错误需要作为可修正工具回执；通用 `write_file` 不得绕过题目校验；无上游产物的节点不能向模型展示 `read_file(input)`。主分支重放采样进一步表明，模型会直接写出合法题目文件而不调用专用工具；现在该产物只接受 `submit_questions`，误用通用写入时回传可修正错误。四项均已修复并纳入定向回归，复跑通过。

## 回归与边界

初次合并当时主分支基线后 `npm test`：132/132 通过。后续将主线 `ee4e666` 并入候选分支，合并角色讨论与本机指挥台服务入口，重建锁文件；增加活动包未知 ACP ID 的加载门禁和 doctor 诊断后，完整 `npm test` 为 198/198。参考包中的 `acp:hermes` 可继续供设计审查，活动包声明该 ID 会在加载时失败。ACP 和 Gateway 的协议夹具测试不证明已连接真实代理/服务；Pi 首节点预检不证明飞书体验、全角色链、OS 级隔离或服务端 Gateway 沙箱。上述外部条件未满足前，三个模块都保持“部分”状态。

将主线 `996588e` 的产物修订后端并入候选分支后，补了执行用途门禁：默认 doctor/pack/install 拒绝离线 `harness` 与未实测适配器；CLI eval 可检查候选团队包的本体和流程，但不会据此发布；飞书候选服务仅在显式测试模式、唯一准入群、独立数据库及实际适配器 opt-in 同时满足时装载候选包。registry 对群和已有项目再次检查 chat ID。离线回归还覆盖测试群配置不一致、跨群已缓存项目、缺少适配器、主库同路径/符号链接/硬链接，`npm test` 206/206。该阶段只验证门禁与契约，尚未启动 Pi/ACP/Gateway 的飞书候选服务；后续 Pi 实测见下节。

## Pi 飞书候选链路：首次失败与原话题重试

在唯一准入的飞书测试群使用未提交的双角色 `pi-live-canary` 与独立数据库联调。首节点 Pi 多轮工具执行成功，进入人工关口；负责人在飞书卡片批准后，`clarify_scope` 的 checkpoint 为 `done`，`scope_brief` 与 `clarify_questions` 各有 v1 正式快照，首节点费用 `$0.00174656`。第二角色 `design_contract` 在一次 `read_file(input)` 使用未声明 artifact ID 后收到 `TOOL_INPUT_NOT_DECLARED`，当时适配器立即终止；项目状态为 `failed`，未写第二节点 checkpoint 或 `system_spec` 版本。项目累计费用 `$0.00266174`，包含失败节点已发生的约 `$0.00091518`。以上只记录状态、费用和产物版本，不保存群聊正文或外部群/项目 ID。

修复后，Pi 工具描述和节点提示列出当前声明的输入 ID，并注入本角色 Wiki；被围栏拒绝的工具调用不执行访问，错误最多四次作为同会话修正反馈，第五次触发 `PI_TOOL_REJECTION_LIMIT`。假 Pi 会话回归验证越权后纠正、重复越权终止、费用保留及无失败产物发布，`npm test` 212/212。

随后在**同一飞书话题**执行 `/retry`，第二角色完成，项目最终为 `done/done`，Bot 在原话题回报 3 份产物及约 `$0.0064` 的累计费用。两个 Pi checkpoint 分别记 `$0.00174656` 与 `$0.00372932`；项目实际累计 `$0.00639106`，与两次成功费用之差 `$0.00091518` 正是首次第二节点失败时已发生且保留的费用，未被重试抹掉。`scope_brief`、`clarify_questions`、`system_spec` 各有一条正式修订记录；`system_spec` 为 11,663 字节，包含 JSON Schema 与闭合 Mermaid 块。第二节点的读取工具记录 1 次拒绝、3 次成功，表明访问围栏仍在生效。候选服务已退出，主线飞书服务恢复为单进程。**该结果证明双角色候选链路闭合；不证明 ACP、OpenClaw Gateway、Pi 五角色、Docker 测试节点或 OS 级隔离已验收。**

## Pi 五角色施工前离线门禁

双角色通过后，五角色代码节点静态复核发现：Pi 的 `test` 工具此前把 Docker 失败压成一个错误码，角色拿不到断言回执；审计角色也没有收到工作流刚生成的独立沙箱证据，后续角色未收到负责人已确认的澄清选项。候选补丁将单次失败 stdout/stderr 限长脱敏后反馈给同一受控会话；Docker 启动异常只给固定码。审计提示只纳入与当前声明源码哈希一致的 `exitCode`、测试计数和哈希摘要，已确认选项随节点上下文传递。

定向假 Pi 会话覆盖测试失败→局部修复→同会话复测→工作流独立验证、未复测拒绝发布、含凭据回执脱敏、启动异常不泄漏、审计源码变更后拒绝旧回执。独立复核又发现 Docker 返回 `exitCode=-1` 或超时的输出可能含宿主异常文本；现在仅 1～124 的真实测试进程非零退出可反馈脱敏诊断，Docker 保留退出码、负数/异常退出码和超时只回固定错误码。新增负数退出、Docker 125 与超时假沙箱回归后，完整 `npm test` 为 **217/217**。用测试占位密钥在无网络的私有 SDK 会话分别初始化 `opencode-go/gpt-6-luna` 与 `opencode-go/kimi-k3.1-pro`，静态目录均识别；这不证明 `kimi-k3.1-pro` 在当前供应商凭据下完成真实调用。固定 Node 沙箱镜像本机已存在。**本节只为五角色现场联调排除确定性代码缺口；Pi 五角色、Docker 节点和文档角色的真实链路仍未运行。**

之后用本机已有模型配置对 `opencode-go/kimi-k3.1-pro` 执行同一独立首节点预检：7 轮中实际调用 `load_skill`、`write_file`、`submit_questions`，`scope_brief` 与 `clarify_questions` 有非空 SHA256，`clarify_scope` 写入 1 条 checkpoint，项目进入 `waiting_gate`，兜底费用约 `$0.0620`。脚本结束删除临时数据库和工作区；该结果只证明 Kimi 的首角色工具循环。另尝试以单群、独立数据库启动五角色候选服务，装包检查与长连接成功，但当时 computer use 无法访问已登录的 Chrome/飞书窗口，内置浏览器要求重新扫码；未发起用户消息，也没有产生五角色项目。候选服务已退出，主线单进程恢复。五角色飞书链路仍未验收。

后续五角色 Pi 本地预检揭示 Docker 挂载路径与测试重试计数缺口，并补上付费尝试的崩溃未知结果阻断及 Pi 预算重启契约；各次真实模型/无网容器结果和外部未验收项见[独立验收笔录](../archive/acceptance/2026-11-30-pi-five-role-local-and-recovery.md)。这不改变上文双角色飞书现场结论，也不代表五角色 Pi 已在飞书跑通。

## ACP 无凭据 macOS 宿主围栏预检

PR13 后续补了离线子进程的 OS 边界：macOS 无凭据夹具使用代码生成的 `deny default` profile，并在每次启动前通过当前 stage 读写、同级和宿主合成文件读写拒绝、stage 内符号链接越界拒绝、派生 Node 读取拒绝的探针。独立审查在原提交 `d5ebe97` 上做了无密钥实证：将 `offlineMacAcpProfile` 追加 `(allow file-read* (literal repoRoot/README.md))`，把 profile 设为当前用户持有、`0600` 且 SHA 正确；原 `prepareMacAcpSandbox` 返回 `pinned-external` 并通过全部探针，随后 `sandbox-exec` 子进程成功读取 stage 外的 `README.md`。SHA 仅防文件变更，不能证明 allowlist 边界。已撤回 profile 路径、哈希配置及执行器传参；现在只生成固定离线 profile。生产入口即使设定 ACP 开关与模型凭据，也在建代理进程前返回 `ACP_ONLINE_SANDBOX_UNVERIFIED`。夹具无沙箱路径只有测试代码显式启用，且要求仓库内固定真实路径的普通文件 `test/fixtures/fake-acp-agent.mjs`、无模型凭据；任意其他脚本在 spawn 前返回 `ACP_TEST_MODE_INVALID`。私有 `CODEX_HOME` 在当前 stage 下创建；未读取或复制本机 ChatGPT 登录资料。

本机 `npm run acp:offline-fixture` 在 `deny default`、无网络、无凭据的 profile 中完成 ACP v1 `initialize` 握手；上述 OS 越权探针以及对本机回环监听端口的网络拒绝探针均通过，模型请求为 0。`npm run acp:offline-preflight` 用同一 profile 启动固定 `codex-acp@2.12.1`，但其原生 app-server 在 `initialize` 阶段被 OS 权限阻断，脚本返回 `ACP_OFFLINE_PREFLIGHT_FAILED`。这说明真实 Codex ACP 仍未握手，更没有真实模型、计费、取消或跨角色完整链；不得放宽成全宿主读写来追求绿灯。静态检查 `apps/`、`packages/`、`scripts/`：旧 profile 环境变量与 `pinned-external` 分支均不存在，服务入口不实例化 `AcpCodexExecutor`，仅离线脚本向生成器传 `offlinePreflight: true`；假凭据与旧 profile 环境变量组合的执行器负测仍返回 `ACP_ONLINE_SANDBOX_UNVERIFIED`。当前 `npm test` 为 238/238，包含 macOS 真实围栏夹具负测；CI 的非 macOS 环境只执行 fail-closed 断言，不冒称宿主隔离实测。后续须为固定代理确定最小系统访问与受控模型出站 profile，复跑同一探针、真实登录和费用测试，再考虑关闭本模块。
