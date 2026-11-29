# 配置参考

本页对应当前 `npm run feishu:dev` 和 macOS `npm run service:install` 服务入口。先复制仓库根目录的 `.env.local.example` 为 `.env.local`，填写当前测试应用和模型的值。`.env.local` 被 Git 忽略。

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
| `CREWOS_ACP_CODEX_ENABLED` | 关闭 | 否 | 设为 `1` 时允许 `acp:codex` 节点使用固定安装的 Codex ACP 代理；本地开发路径仍待目标主机 OS 级读写隔离验收。 |
| `CREWOS_ACP_CODEX_API_KEY` | 无 | 启用 Codex ACP 时必填 | 只传入该代理子进程的模型凭据；不复用业务 Bot 或直接 Messages 模型密钥。 |
| `CREWOS_OPENCLAW_GATEWAY_URL` | 无 | 启用 OpenClaw 时必填 | Gateway WebSocket 地址；设置后加载独立的 `openclaw` 运行时。 |
| `CREWOS_OPENCLAW_GATEWAY_TOKEN` | 无 | 启用 OpenClaw 时必填 | Gateway 配对引导 token；不会进入角色提示或项目事件。 |
| `CREWOS_OPENCLAW_IDENTITY_FILE` | 无 | 启用 OpenClaw 时必填 | 主机持有的设备身份 JSON 绝对路径，文件权限须为 600；包含 deviceId 与 Ed25519 公私钥。 |
| `CREWOS_OPENCLAW_DEVICE_TOKEN_FILE` | 无 | 启用 OpenClaw 时必填 | 配对后设备 token 的受限本地文件绝对路径，CrewOS 以 600 写入。 |
| `CREWOS_OPENCLAW_AGENT_MAP_JSON` | 无 | 启用 OpenClaw 时必填 | `{"packId:roleId":"gateway-agent-id"}` 映射；未映射角色明确失败，不回退到直接模型。 |
| `CREWOS_PI_ENABLED` | 关闭 | 否 | 设为 `1` 时启用独立 Pi SDK 角色运行时；真实模型首节点已预检，五角色和常驻服务链路尚未验收。 |
| `CREWOS_PI_PROVIDER` | `opencode-go` | 否 | Pi SDK 静态模型目录中的供应商 ID。 |
| `CREWOS_PI_MODEL` | `MODEL_NAME` | 否 | Pi SDK 静态模型目录中的精确模型 ID。 |
| `CREWOS_PI_API_KEY` | `MODEL_API_KEY` | 否 | Pi 模型凭据；仅用于当前 Pi SDK 内存运行时。 |
| `CREWOS_DEFAULT_PACK_ID` | `mvp-fullstack-crew` | 否 | 新准入群首次写入 `channels` 时的团队包 ID。已有群按表中 `default_pack_id` 运行，不受重启时此变量变更影响。 |
| `CREWOS_PACK_DIR` | 无 | 否 | 旧配置兼容项；未设 `CREWOS_DEFAULT_PACK_ID` 时取目录名作为初始包 ID，实际包仍从仓库 `crews/<ID>/` 读取。 |
| `CREWOS_DB_PATH` | `data/crewos.sqlite` | 否 | SQLite 文件路径；相对路径按仓库工作目录解析。 |
| `CREWOS_SANDBOX_IMAGE` | 源码锁定的 `node@sha256` 镜像 | 否 | 无网 Node 沙箱镜像，必须写完整 SHA256 引用。 |
| `CREWOS_DOCKER_BIN` | `docker` | 否 | Docker CLI 路径；macOS 服务安装脚本会写入找到的绝对路径。 |
| `CREWOS_INGRESS_TRACE` | 关闭 | 否 | 设为 `1` 时输出 SDK 入站、白名单/话题过滤、装包与入库阶段的元数据，不输出消息正文或 ID；用于联调定位早退。 |
| `CREWOS_CONSOLE_ENABLED` | 关闭 | 否 | 仅显式设为 `1` 才启动本机 `127.0.0.1:4870` 只读指挥台。尚无登录鉴权，不能向其他用户或公网开放。 |

`channels` 表是现有群的运行时配置来源。服务启动时只给尚未登记的准入群写入初始包及该包预算；后续新项目读取该群当前的 `default_pack_id`、`default_budget_usd` 和 `step_budget_usd`。旧项目继续使用立项时锁定的包版本和哈希。当前没有管理员界面修改这些字段；维护者可在停服务后备份数据库并更新 `channels`，重新启动时服务会验证每个准入群所选包是否可执行。

同一飞书应用在联调和常驻运行期间应只有一个长连接消费者。启动前检查原服务是否仍加载、是否配置自动重启；切换应用时先停原服务并禁用其自动重启，再启动 CrewOS。双消费者会分流或抢收群消息，表现为 `/new` 和普通群消息偶发无回执；这不是群消息权限的替代配置。当前本机检查记录见[服务路由验收记录](../implementation/service-guard-pack-routing-acceptance.md)。

模型需支持 Anthropic `tool_use`。费用优先取响应中的 `usage.opencode.list_cost` 或 `usage.cost`；缺少费用时，只有已收录单价且返回有效 token 用量的 OpenCode Go 模型可按内置表估算，其余请求以 `MODEL_COST_UNKNOWN` 阻断。查看项目预算用飞书 `/budget 项目ID`；预算暂停后的负责人重启命令和额度上限见[预算模块](../modules/09-budget-telemetry.md)。实际费用以模型供应商账单为准。
