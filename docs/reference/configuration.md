# 配置参考

个人测试租户的后台飞书用户指令使用独立的[用户身份测试 CLI 配置](feishu-user-test-cli.md)；它不读取业务 Bot 的 `FEISHU_APP_ID` 或 `FEISHU_APP_SECRET`。

本页对应业务 `npm run feishu:dev`、管理员 `npm run admin:dev` 与常驻服务入口。当前本机使用 [Linux 原生常驻部署](resident-linux-runtime.md)，保留 macOS 兼容入口。先复制仓库根目录的 `.env.local.example` 为 `.env.local`，填写当前测试应用和 Pi 网关的值。`.env.local` 被 Git 忽略，常驻安装前须属于当前用户且权限为 `600`。

Pi 与重型 Codex App Server 的固定依赖及网关接线见[外部运行时配置](external-runtimes.md)。业务与管理员入口未设置外部运行时列表时默认启用 `pi`；按需设为 `pi,codex` 时同时启用重型 `codex` 运行时并复用同一网关与出口账本。显式列表不含已配置网关运行时会因讨论和评测网关缺失而拒绝启动。手写 Messages 角色执行器已删除。

| 变量 | 默认值 | 必填 | 作用 |
| --- | --- | --- | --- |
| `FEISHU_APP_ID` | 无 | 是 | 飞书/Lark 测试应用 ID。 |
| `FEISHU_APP_SECRET` | 无 | 是 | 同一应用的密钥。 |
| `FEISHU_TEST_CHAT_ID` | 无 | 与复数变量二选一 | 单个准入群 ID。 |
| `FEISHU_TEST_CHAT_IDS` | 无 | 与单数变量二选一 | 逗号分隔的准入群 ID；设置时优先于单数变量。服务会去重。 |
| `FEISHU_DOMAIN` | `feishu` | 否 | `feishu` 或 `lark`；必须与已登记群的域名一致。 |
| `MODEL_BASE_URL` | `config/models.json` 默认值 | 否 | 轻量 3 元组模型接入地址，支持任意合法 `https://...` 或本机/宿主机/局域网 `http://...` OpenAI 兼容端点（如 `http://127.0.0.1:11434/v1`、`http://host.docker.internal:11434/v1`）。 |
| `MODEL_API_KEY` | 无（本机回环端点默认 `local`） | 否 | 轻量 3 元组上游密钥，仅由出口记账件或直连评测读取，绝不传入 `pi` 或 `codex` 子进程；无密钥本机端点（如 Ollama）可填 `ollama` 或留空。 |
| `MODEL_NAME` | `config/models.json` 默认值 | 否 | 轻量 3 元组默认模型名（如 `qwen3:8b-local`、`qwen-plus`、`gpt-6-luna`），无硬编码模型白名单。 |
| `MODEL_CODING_NAME` | 回退 `MODEL_NAME` | 否 | 可选研发/编码角色与 `coding` 用途模型覆盖。 |
| `MODEL_CRITIC_NAME` | 回退 `MODEL_NAME` | 否 | 可选审计/审阅角色与 `critic` 用途模型覆盖。 |
| `MODEL_VISION_NAME` | 回退 `MODEL_NAME` | 否 | 可选视觉角色与 `vision` 用途模型覆盖。 |
| `MODEL_INPUT_COST_PER_MILLION` | 无 | 否 | 可选输入 token 单价（USD / 1M tokens），与 `MODEL_OUTPUT_COST_PER_MILLION` 共同启用 `configured_rate` 结算。 |
| `MODEL_OUTPUT_COST_PER_MILLION` | 无 | 否 | 可选输出 token 单价（USD / 1M tokens）。 |
| `MODEL_CACHE_READ_COST_PER_MILLION` | 回退输入单价 | 否 | 可选缓存读取 token 单价（USD / 1M tokens）。 |
| `MODEL_WIRE_API` | 自动推断 | 否 | 可选 `chat_completions` 或 `responses`；非 `opencode-go` 自定义端点默认 `chat_completions`。 |
| `CREWOS_DEFAULT_PACK_ID` | `mvp-fullstack-crew` | 否 | 新准入群首次写入 `channels` 时的团队包 ID。已有群按表中 `default_pack_id` 运行，不受重启时此变量变更影响。 |
| `CREWOS_PACK_DIR` | 无 | 否 | 旧配置兼容项；未设 `CREWOS_DEFAULT_PACK_ID` 时取目录名作为初始包 ID，实际包仍从仓库 `crews/<ID>/` 读取。 |
| `CREWOS_HOST_ENVIRONMENT_FILE` | 无 | 激活已发布 CrewForge 包时是 | 本机实际宿主能力 JSON 文件。业务服务据此复验正式 ZIP 的 CrewOS 版本、模型、工具与沙箱契约；缺失时只允许既有无 Forge 会话的 canary 包。示例见[宿主能力文件](host-environment.example.json)。 |
| `CREWOS_EVAL_STATE_DIR` | `~/.crewos` | 跨进程正式包激活时是 | 本机评测签名状态目录。管家签发报告与业务服务校验正式 ZIP 必须使用同一目录及其本机签名密钥；不能将密钥提交仓库。 |
| `CREWOS_DB_PATH` | `data/crewos.sqlite` | 否 | SQLite 文件路径；相对路径按仓库工作目录解析。 |
| `CREWOS_SANDBOX_IMAGE` | 源码锁定的 `node@sha256` 镜像 | 否 | 无网 Node 沙箱镜像，必须写完整 SHA256 引用。 |
| `CREWOS_EXTERNAL_RUNTIMES` | `pi`（业务／管理员入口） | 否 | 逗号分隔的运行时，支持 `pi` 与 `codex`（如 `pi` 或 `pi,codex`）；其他名称（含已退役的原生编码桥）一律拒绝启动。默认团队包使用 `pi`；启用 `codex` 时额外校验本地 `@openai/codex@0.172.0` 二进制可用性。 |
| `CREWOS_PI_GATEWAY_URL` | 无；本机模板为 `http://127.0.0.1:18080` | 启用 `pi` 或 `codex` 时是（direct 模式可省略回退至账本地址） | Bifrost 或直连出口账本 HTTP 根地址。 |
| `CREWOS_PI_LEDGER_URL` | 无；本机模板为 `http://127.0.0.1:18081` | 启用 `pi` 或 `codex` 时是 | 出口记账件控制 API 根地址；须与网关所用记账件相同。 |
| `CREWOS_PI_GATEWAY_MODE` | 自动（有 `BIFROST_SETUP_TOKEN` 为 `bifrost`，否则有 `CREWOS_EGRESS_INTERNAL_TOKEN` 为 `direct`） | 否 | 显式选择 `bifrost` 或轻量直连出口账本 `direct` 模式。 |
| `BIFROST_SETUP_TOKEN` | 无 | `bifrost` 模式是 | 为 `pi`/`codex` attempt、讨论回合和评测 job 创建短期 Bifrost 虚拟密钥；不交给子进程或 Pi SDK。 |
| `CREWOS_EGRESS_INTERNAL_TOKEN` | 无 | `direct` 模式是 | 直连出口记账件推理鉴权令牌；仅留在父进程，不交给子进程。 |
| `CREWOS_EGRESS_ADMIN_TOKEN` | 无 | 启用 `pi` 或 `codex` 时是 | 注册、查询及取消出口 lease；只留在父进程，不交给 Pi SDK、Codex App Server 或评测子进程。 |
| `CREWOS_DOCKER_BIN` | `docker` | 否 | Docker CLI 路径；macOS 服务安装脚本会写入找到的绝对路径。 |
| `CREWOS_INGRESS_TRACE` | 关闭 | 否 | 设为 `1` 时输出 SDK 入站、白名单/话题过滤、装包与入库阶段的元数据，不输出消息正文或 ID；用于联调定位早退。 |
| `CREWOS_CONSOLE_ENABLED` | 关闭 | 否 | 仅显式设为 `1` 才启动本机 `127.0.0.1` 指挥台；未配对只读，写操作须由可信飞书身份配对后授权。不是生产 SSO，不能绑定公网。 |
| `CREWOS_CONSOLE_PORT` | `4870` | 否 | 指挥台端口，须为十进制整数 `1024`～`65535`；仅在启用指挥台时解析，错误值在打开数据库或连接飞书前报 `CREWOS_CONSOLE_PORT_INVALID`。不能配置监听地址。 |

`channels` 表是现有群的运行时配置来源。服务启动时只给尚未登记的准入群写入初始包及该包预算；后续新项目读取该群当前的 `default_pack_id`、`default_budget_usd` 和 `step_budget_usd`。若包属于 CrewForge 已发布会话，运行时从固定正式 ZIP 复验并安装只含审批文件的快照，草稿目录的后来改动不会成为新项目本体；ZIP 缺失、篡改或宿主不兼容均拒绝立项。旧项目继续使用立项时锁定的包版本和哈希。配置管理员通过 `/bind` 或已配对 Web 更新团队、默认预算和业务背景，采用版本比较与审计；仅影响新项目，不扩大环境变量准入白名单。具体用法见[业务交互说明](feishu-business.md)。

同一飞书应用在联调和常驻运行期间应只有一个长连接消费者。启动前检查原服务是否仍加载、是否配置自动重启；切换应用时先停原服务并禁用其自动重启，再启动 CrewOS。双消费者会分流或抢收群消息，表现为 `/new` 和普通群消息偶发无回执；这不是群消息权限的替代配置。当前本机检查记录见[服务路由验收记录](../implementation/service-guard-pack-routing-acceptance.md)。

默认 Pi 模型需支持工具调用。Pi attempt、Codex attempt、群聊、角色讨论与正式评测均按出口账本的 3 级诚实结算口径（`vendor_receipt` → `configured_rate` → `unpriced_tokens`）落盘回执；HTTP 流中断、缺终态帧或畸形供应商回执仍严格保持 `unknown` 并阻断自动完成。查看项目预算用飞书 `/budget 项目ID`；预算暂停后的负责人重启命令和额度上限见[预算模块](../modules/09-budget-telemetry.md)。真实供应商账单仍须现场对账。

独立预览的专用 daemon socket、运行目录和 Docker CLI 变量，以及启动与回收命令，见[独立预览部署](preview.md)。这些变量只用于 `npm run preview:compose` 与 `npm run preview`，不属于飞书长连接入口。

## 独立管理员应用

管理员 Bot 使用第二个飞书应用和长连接，接收白名单管理员私聊或指定运维群中的 `/forge` 命令。PR15 在隔离群完成 F-0003 的拆解、搭建、真实模型评测报告导入、变更审阅与卡片批准，发布了正式包；热修仍止于“批准待发布”，不能据此宣称自动热修已经完成。`npm run admin:dev` 用于前台联调；macOS 常驻入口使用独立的 `cn.crewos.feishu-admin` LaunchAgent，不会启动或停止业务 Bot。

| 变量 | 默认值 | 必填 | 作用 |
| --- | --- | --- | --- |
| `FEISHU_ADMIN_APP_ID` | 无 | 启动管理员入口时是 | 独立管理员应用 ID；必须不同于 `FEISHU_APP_ID`。 |
| `FEISHU_ADMIN_APP_SECRET` | 无 | 启动管理员入口时是 | 独立管理员应用密钥。 |
| `FEISHU_ADMIN_UNION_IDS` | 无 | 启动管理员入口或使用业务群配置时是 | 逗号分隔的管理员 `union_id` 白名单；业务 `/bind` 和 Web 群配置也使用此名单。缺失 `union_id` 的事件不处理。 |
| `FEISHU_ADMIN_OPS_CHAT_IDS` | 无 | 启动管理员入口时是 | 逗号分隔的运维群 ID；只有这些群的 @管家或显式命令会进入入口。 |
| `FEISHU_ADMIN_NOTIFY_CHAT_ID` | 无 | 启动管理员入口时是 | 接收聚合告警卡的运维群 ID；必须包含于 `FEISHU_ADMIN_OPS_CHAT_IDS`。管理员私聊仍可使用 `/forge`。 |
| `CREWOS_ADMIN_STUDIO_ENABLED` | 关闭 | 否 | 设为 `1` 后开启独立管理员工坊，须通过管理员 Bot 配对。 |
| `CREWOS_ADMIN_STUDIO_PORT` | `4873` | 否 | 严格十进制整数 `1024`～`65535`，只监听 `127.0.0.1`；错误值在打开数据库或飞书连接前拒绝。 |

工坊完整操作与评测范围见[管理员工坊](admin-studio.md)。真实评测与正式包启用需要 `CREWOS_HOST_ENVIRONMENT_FILE` 声明已核实的宿主能力；未知模型单价、内容哈希变化或预算不足均不启动模型请求。

管理员入口与业务入口使用同一个 `CREWOS_DB_PATH`，但各自只有一个对应应用的长连接消费者。告警卡投递后落库消息 ID，进程重启可继续更新；远端发送成功而本地事务尚未提交的极短故障窗口仍需外部消息核对，因此不宣称跨进程“恰好一次”。

常驻安装前先停掉同一管理员应用的前台 `admin:dev` 进程，避免两个消费者抢收。执行 `npm run admin:service:check` 验证编译入口、私有配置、独立 App ID、管理员与运维群白名单，以及告警群属于运维群；再运行 `npm run admin:service:install` 安装并启动。运行状态用 `npm run admin:service:status` 查看；后续 `start`、`stop`、`uninstall` 分别有对应的 `admin:service:*` 命令。`start` 会重新检查配置与 plist，发现失配时要求重新安装。2026-11-30 已在主目录验证手动重启换进程后，管理员群内帮助命令得到原话题回帖；异常崩溃自动恢复、常驻实例的真实故障告警仍待现场验证。脚本测试只证明本机配置和服务隔离。
