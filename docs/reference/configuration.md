# 配置参考

本页对应业务 `npm run feishu:dev`、管理员 `npm run admin:dev` 与两套 macOS 常驻服务入口。先复制仓库根目录的 `.env.local.example` 为 `.env.local`，填写当前测试应用和模型的值。`.env.local` 被 Git 忽略，常驻安装前须属于当前用户且权限为 `600`。

| 变量 | 默认值 | 必填 | 作用 |
| --- | --- | --- | --- |
| `FEISHU_APP_ID` | 无 | 是 | 飞书/Lark 测试应用 ID。 |
| `FEISHU_APP_SECRET` | 无 | 是 | 同一应用的密钥。 |
| `FEISHU_TEST_CHAT_ID` | 无 | 与复数变量二选一 | 单个准入群 ID。 |
| `FEISHU_TEST_CHAT_IDS` | 无 | 与单数变量二选一 | 逗号分隔的准入群 ID；设置时优先于单数变量。服务会去重。 |
| `FEISHU_DOMAIN` | `feishu` | 否 | `feishu` 或 `lark`；必须与已登记群的域名一致。 |
| `MODEL_BASE_URL` | 无 | 是 | Anthropic 兼容模型服务基址；运行时请求其 `/v1/messages`。 |
| `MODEL_API_KEY` | 无 | 是 | 模型服务密钥。 |
| `MODEL_NAME` | 无 | 是 | 默认工具调用模型名称。 |
| `MODEL_BUILDER_NAME` | `MODEL_NAME` | 否 | 仅覆盖 `fullstack-builder` 角色的模型。 |
| `CREWOS_ACP_CODEX_ENABLED` | 关闭 | 否 | 预留开关；当前设为 `1` 时服务明确返回 `ACP_ONLINE_SANDBOX_UNVERIFIED`，不启动真实 ACP。离线无凭据 OS 围栏可运行 `npm run acp:offline-fixture`。 |
| `CREWOS_ACP_CODEX_API_KEY` | 无 | 后续正式验收时必填 | 只传入该代理子进程的专用模型凭据；不复用业务 Bot、直接 Messages 密钥或本机 ChatGPT 登录会话。当前不会使用。 |
| `CREWOS_OPENCLAW_GATEWAY_URL` | 无 | 启用 OpenClaw 时必填 | Gateway WebSocket 地址；设置后加载独立的 `openclaw` 运行时。 |
| `CREWOS_OPENCLAW_GATEWAY_TOKEN` | 无 | 启用 OpenClaw 时必填 | Gateway 配对引导 token；不会进入角色提示或项目事件。 |
| `CREWOS_OPENCLAW_IDENTITY_FILE` | 无 | 启用 OpenClaw 时必填 | 主机持有的设备身份 JSON 绝对路径，文件权限须为 600；包含 deviceId 与 Ed25519 公私钥。 |
| `CREWOS_OPENCLAW_DEVICE_TOKEN_FILE` | 无 | 启用 OpenClaw 时必填 | 配对后设备 token 的受限本地文件绝对路径，CrewOS 以 600 写入。 |
| `CREWOS_OPENCLAW_AGENT_MAP_JSON` | 无 | 启用 OpenClaw 时必填 | `{"packId:roleId":"gateway-agent-id"}` 映射；未映射角色明确失败，不回退到直接模型。 |
| `CREWOS_PI_ENABLED` | 关闭 | 否 | 设为 `1` 时启用独立 Pi SDK 角色运行时；真实模型首节点已预检，五角色和常驻服务链路尚未验收。 |
| `CREWOS_PI_PROVIDER` | `opencode-go` | 否 | Pi SDK 静态模型目录中的供应商 ID。 |
| `CREWOS_PI_MODEL` | `MODEL_NAME` | 否 | Pi SDK 静态模型目录中的精确模型 ID。 |
| `CREWOS_PI_API_KEY` | `MODEL_API_KEY` | 否 | Pi 模型凭据；仅用于当前 Pi SDK 内存运行时。 |
| `CREWOS_RUNTIME_TEST_MODE` | 关闭 | 候选适配器飞书联调时必填 | 仅接受 `1`；与下面的单群 ID、独立数据库和对应适配器 opt-in 一起使用。它不使团队包具备正式发布资格。 |
| `CREWOS_RUNTIME_TEST_CHAT_ID` | 无 | 测试模式必填 | 必须与 `FEISHU_TEST_CHAT_ID(S)` 解析后的唯一准入群 ID 完全一致；registry 会在群与项目级再次验证。 |
| `CREWOS_DEFAULT_PACK_ID` | `mvp-fullstack-crew` | 否 | 新准入群首次写入 `channels` 时的团队包 ID。已有群按表中 `default_pack_id` 运行，不受重启时此变量变更影响。 |
| `CREWOS_PACK_DIR` | 无 | 否 | 旧配置兼容项；未设 `CREWOS_DEFAULT_PACK_ID` 时取目录名作为初始包 ID，实际包仍从仓库 `crews/<ID>/` 读取。 |
| `CREWOS_HOST_ENVIRONMENT_FILE` | 无 | 激活已发布 CrewForge 包时是 | 本机实际宿主能力 JSON 文件。业务服务据此复验正式 ZIP 的 CrewOS 版本、模型、工具与沙箱契约；缺失时只允许既有无 Forge 会话的 canary 包。示例见[宿主能力文件](host-environment.example.json)。 |
| `CREWOS_EVAL_STATE_DIR` | `~/.crewos` | 跨进程正式包激活时是 | 本机评测签名状态目录。管家签发报告与业务服务校验正式 ZIP 必须使用同一目录及其本机签名密钥；不能将密钥提交仓库。 |
| `CREWOS_DB_PATH` | `data/crewos.sqlite` | 测试模式必填 | SQLite 文件路径；测试模式必须显式指向当前工作树 `data/` 下不同于 `crewos.sqlite` 的直接子文件，不能是符号链接或主库硬链接。 |
| `CREWOS_SANDBOX_IMAGE` | 源码锁定的 `node@sha256` 镜像 | 否 | 无网 Node 沙箱镜像，必须写完整 SHA256 引用。 |
| `CREWOS_DOCKER_BIN` | `docker` | 否 | Docker CLI 路径；macOS 服务安装脚本会写入找到的绝对路径。 |
| `CREWOS_INGRESS_TRACE` | 关闭 | 否 | 设为 `1` 时输出 SDK 入站、白名单/话题过滤、装包与入库阶段的元数据，不输出消息正文或 ID；用于联调定位早退。 |
| `CREWOS_CONSOLE_ENABLED` | 关闭 | 否 | 仅显式设为 `1` 才启动本机 `127.0.0.1:4870` 只读指挥台。尚无登录鉴权，不能向其他用户或公网开放。 |

`channels` 表是现有群的运行时配置来源。服务启动时只给尚未登记的准入群写入初始包及该包预算；后续新项目读取该群当前的 `default_pack_id`、`default_budget_usd` 和 `step_budget_usd`。若包属于 CrewForge 已发布会话，运行时从固定正式 ZIP 复验并安装只含审批文件的快照，草稿目录的后来改动不会成为新项目本体；ZIP 缺失、篡改或宿主不兼容均拒绝立项。旧项目继续使用立项时锁定的包版本和哈希。当前没有管理员界面修改这些字段；维护者可在停服务后备份数据库并更新 `channels`，重新启动时服务会验证每个准入群所选包是否可执行。

候选运行时联调需在独立工作树准备 `data/` 目录和数据库副本，再同时设置 `CREWOS_RUNTIME_TEST_MODE=1`、`CREWOS_RUNTIME_TEST_CHAT_ID`、唯一的 `FEISHU_TEST_CHAT_ID`、该副本的 `CREWOS_DB_PATH` 与目标适配器的 opt-in。服务只接收该群的事件；registry 对既有项目也核对群归属。仅设置 Pi/ACP/Gateway 开关不会绕开默认发布门禁。`harness` 只供 CLI eval，不能进入飞书服务。此路径属于候选联调，不替代真实适配器验收或正式 CrewPack 发布。

同一飞书应用在联调和常驻运行期间应只有一个长连接消费者。启动前检查原服务是否仍加载、是否配置自动重启；切换应用时先停原服务并禁用其自动重启，再启动 CrewOS。双消费者会分流或抢收群消息，表现为 `/new` 和普通群消息偶发无回执；这不是群消息权限的替代配置。当前本机检查记录见[服务路由验收记录](../implementation/service-guard-pack-routing-acceptance.md)。

模型需支持 Anthropic `tool_use`。费用优先取响应中的 `usage.opencode.list_cost` 或 `usage.cost`；缺少费用时，只有已收录单价且返回有效 token 用量的 OpenCode Go 模型可按内置表估算，其余请求以 `MODEL_COST_UNKNOWN` 阻断。查看项目预算用飞书 `/budget 项目ID`；预算暂停后的负责人重启命令和额度上限见[预算模块](../modules/09-budget-telemetry.md)。实际费用以模型供应商账单为准。

独立预览的专用 daemon socket、运行目录和 Docker CLI 变量，以及启动与回收命令，见[独立预览部署](preview.md)。这些变量只用于 `npm run preview:compose` 与 `npm run preview`，不属于飞书长连接入口。

## 独立管理员应用

管理员 Bot 使用第二个飞书应用和长连接，接收白名单管理员私聊或指定运维群中的 `/forge` 命令。PR15 在隔离群完成 F-0003 的拆解、搭建、真实模型评测报告导入、变更审阅与卡片批准，发布了正式包；热修仍止于“批准待发布”，不能据此宣称自动热修已经完成。`npm run admin:dev` 用于前台联调；macOS 常驻入口使用独立的 `cn.crewos.feishu-admin` LaunchAgent，不会启动或停止业务 Bot。

| 变量 | 默认值 | 必填 | 作用 |
| --- | --- | --- | --- |
| `FEISHU_ADMIN_APP_ID` | 无 | 启动管理员入口时是 | 独立管理员应用 ID；必须不同于 `FEISHU_APP_ID`。 |
| `FEISHU_ADMIN_APP_SECRET` | 无 | 启动管理员入口时是 | 独立管理员应用密钥。 |
| `FEISHU_ADMIN_UNION_IDS` | 无 | 启动管理员入口时是 | 逗号分隔的管理员 `union_id` 白名单。缺失 `union_id` 的事件不处理。 |
| `FEISHU_ADMIN_OPS_CHAT_IDS` | 无 | 启动管理员入口时是 | 逗号分隔的运维群 ID；只有这些群的 @管家或显式命令会进入入口。 |
| `FEISHU_ADMIN_NOTIFY_CHAT_ID` | 无 | 启动管理员入口时是 | 接收聚合告警卡的运维群 ID；必须包含于 `FEISHU_ADMIN_OPS_CHAT_IDS`。管理员私聊仍可使用 `/forge`。 |

管理员入口与业务入口使用同一个 `CREWOS_DB_PATH`，但各自只有一个对应应用的长连接消费者。告警卡投递后落库消息 ID，进程重启可继续更新；远端发送成功而本地事务尚未提交的极短故障窗口仍需外部消息核对，因此不宣称跨进程“恰好一次”。

常驻安装前先停掉同一管理员应用的前台 `admin:dev` 进程，避免两个消费者抢收。执行 `npm run admin:service:check` 验证编译入口、私有配置、独立 App ID、管理员与运维群白名单，以及告警群属于运维群；再运行 `npm run admin:service:install` 安装并启动。运行状态用 `npm run admin:service:status` 查看；后续 `start`、`stop`、`uninstall` 分别有对应的 `admin:service:*` 命令。`start` 会重新检查配置与 plist，发现失配时要求重新安装。2026-11-30 已在主目录验证手动重启换进程后，管理员群内帮助命令得到原话题回帖；异常崩溃自动恢复、常驻实例的真实故障告警仍待现场验证。脚本测试只证明本机配置和服务隔离。
