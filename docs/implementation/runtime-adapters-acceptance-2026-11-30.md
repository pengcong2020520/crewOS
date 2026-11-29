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
