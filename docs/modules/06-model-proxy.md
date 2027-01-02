# 06-model-proxy · 模型路由与熔断

## 提额前复核本次尝试

带尝试标识的预算暂停需要重新核对请求、角色和项目，使用记账时的同一套用量回执校验。只有尚未发出且费用为零，或回执完整且本次费用已全部入账，才可继续检查[负责人提额条件](09-budget-telemetry.md#让负责人判断下一步)。只读复核不会结算费用或发起请求。

## SDK 升级回归

Pi 的两个直接依赖锁定为同一版本。升级时在干净安装上复跑真实内存会话、本地供应商、两种工具编码和逐请求回执测试。锁文件同时覆盖正文解析器、版本范围校验和仅供评测的开发依赖，分别运行 `npm audit --omit=dev` 与 `npm audit`。

## Pi 工具格式与出口会话

Pi SDK 会按模型兼容配置，选择请求顶层的 `tools` 或第一条开发者消息内的 `additional_tools`。两种格式必须互斥。两者都只接受本次角色已登记的函数工具，进入供应商前都要核对工具定义哈希。空列表、超过 32 个工具、混用两种格式、重名、未知名称或定义不符均须拒绝。

OpenCode Go 出口只向已配置的官方 HTTPS 地址传递合法会话标识。网关未透传时，以账本租约分配稳定的会话标识，同一租约内复用。其它上游不带该标识。直连聊天和评测桥也按相同的地址规则发送。评测桥对话 ID 先做摘要，避免将原始项目或话题名放入标头。

原生工具调用使用与计费出口相同的 8 MiB 响应上限，覆盖流式事件分片的开销。回显模式仍为 1 MiB。请求大小、最大输出 token、请求次数和费用各自独立约束。

协调角色先提交范围书，最后单独调用 `submit_questions` 提交澄清题。在声明了 `max_three_clarify_questions` 且无需沙箱测试的协调任务中，题目通过校验且写入成功后，若本次已加载全部声明技能、已提交全部声明产物，工具向 Pi 返回 `terminate: true`。Pi 只在本批所有工具都请求结束时停止请求模型。产物或技能仍缺失时，回执列出待补内容。题目未通过校验时可纠正后再提交。

结束工具调用后，执行器仍核对供应商回执、费用、草稿和节点校验结果。只有工作流能发布产物并进入范围确认，负责人仍须在飞书拍板。`test/pi-durable-attempt.test.ts` 使用真实 Pi SDK 和本地模拟供应商，检查重复提交、请求数与费用。`test/pi-agent-executor.test.ts` 覆盖缺少技能、缺少范围书和无效选项。

`test/pi-durable-attempt.test.ts` 使用真实 Pi SDK 和模拟响应，验证两种工具格式、两轮计费以及不合法的声明。`test/egress-ledger.test.ts` 用本地回执检查会话范围。供应商实际接受请求和项目交付须单独验证。

## Phase 1 · PR-1 · 轻量 3 元组模型解耦与 3 级诚实计费（本次实施）

模型层移除对 `opencode-go`、`opencode.ai`、`gpt-6-luna` 与 `usage.opencode.list_cost` 的硬编码锁定，改为以轻量 3 元组（`MODEL_BASE_URL`、`MODEL_API_KEY`、`MODEL_NAME`）加可选角色/用途覆盖（`MODEL_CODING_NAME`、`MODEL_CRITIC_NAME`、`MODEL_VISION_NAME` 或 `config/models.json`）接入任意 OpenAI 兼容端点（含本地 Ollama、vLLM、DashScope、DeepSeek、OpenCode Go 等）。详细设计与实测记录见[轻量 3 元组模型解耦记录](../implementation/lightweight-model-decoupling.md)。

- **双协议与双网关模式**：`EgressLedgerProxy`、`ModelResponseBroker`、`PiAgentExecutor`、`scoped-model-gateway.ts` 与 `model-chat.ts` 同时支持 `/v1/chat/completions` 与 `/v1/responses`；支持 Bifrost + 出口账本容器栈与 `CREWOS_PI_GATEWAY_MODE=direct` 轻量直连出口账本模式。`MODEL_API_KEY` 仅留在出口账本边界内，绝不进入 `pi` 或 `codex` 子进程；无密钥本机端点（`127.0.0.1`、`localhost`、`host.docker.internal`、`host.lima.internal`）可填占位值或自动回退 `local`。
- **3 级诚实计费**：出口账本按 `vendor_receipt`（`usage.opencode.list_cost` 或 `usage.cost`）→ `configured_rate`（`MODEL_INPUT_COST_PER_MILLION` / `MODEL_OUTPUT_COST_PER_MILLION` / 可选 `MODEL_CACHE_READ_COST_PER_MILLION`）→ `unpriced_tokens`（记录真实 token 数、`costUsd=0`、`status='completed'`）诚实结算，并持久写入 `cost_source`；缺终态帧或流断裂仍严格 fail-closed 为 `unknown` 并锁止 lease。
- **截断恢复与沙箱失败诊断**：出口账本持久化 `finish_reason` 与 `incomplete_reason`；`CodexAttemptMeter` 对干净的 `status='incomplete'`（`incomplete_details.reason='max_output_tokens'`）正常结算而非直接置为致命失败；`external-role-context.ts` 对齐配置的 `maxOutputTokens`（默认 `8192`）；`WorkflowRunner`、`PiAgentExecutor` 与 `CodexAppServerExecutor` 在沙箱测试失败/超时事件中附带脱敏且 `<= 4096` 字符的 `failureExcerpt`。
- **验证证据**：新增 `test/lightweight-model-decoupling.test.ts`（6/6 通过），覆盖 3 元组双协议、`unpriced_tokens` / `configured_rate`、断流 fail-closed、按用途/角色覆盖、Codex `max_output_tokens` 截断续跑及脱敏 `failureExcerpt`；另在宿主机针对本地 Ollama `qwen3:8b-local`（`http://127.0.0.1:11434/v1`，`$0`）完成 `model-chat` 与真实 Pi SDK 工具调用及产物发布端到端实测（详见实施记录）。

## Step 7 · Codex App Server 复用统一模型网关与出口账本（施工契约）

重型研发运行时 `runtime: codex`（直接驱动精确锁定的 `@openai/codex@0.172.0` `app-server` JSON-RPC 2.0 stdio）与 `pi` 共享同一套 Bifrost（`127.0.0.1:18080`）与出口记账件（`127.0.0.1:18081`）模型网关。

- **零原始供应商密钥**：每次 Codex attempt 启动前通过 `PiGatewayClient.createLease` 领取绑定项目、节点、attempt、请求上限、输出上限与预算的出口 lease（Bifrost 模式同时签发只允许 `gpt-6-luna` 的短期虚拟密钥）。父进程本地回环中转（`CodexAttemptMeter`）仅把本地网关地址（`OPENAI_BASE_URL` 与 `-c model_providers.crewos_gateway.base_url`）与按 attempt 生成的一次性 capability token（`OPENAI_API_KEY`）传给经过严格环境变量清洗的 Codex 子进程；真实供应商密钥仅留在出口记账件，`BIFROST_*`、`CREWOS_EGRESS_*`、`FEISHU_*`、`MODEL_API_KEY` 等宿主凭据及 lease 令牌均不进入子进程或命令行参数。
- **逐次外发记账与结算**：父进程中转在每次 `POST /v1/responses` 前以 `0o600` + `fsync` 落盘 `started` 意图、同步调用 `runtimeAttempt.markDispatched()`，随后携虚拟密钥与 lease 头转发到统一网关，并逐次与出口账本的 `completed` 回执核对精确 `list_cost`、token 用量与 `rawSha256`。缺终态、断连、超时、取消或回执不匹配时标记 `unknown` 并锁止 lease，阻断不安全的自动重试。- **验证边界**：本轮仅以本地合成 JSON-RPC `app-server` 子进程及本地合成 Bifrost/出口记账件做 `$0` 离线验证，不执行任何付费供应商调用，不代表 Linux guest 或飞书现场验收。

### Codex 研发与独立沙箱的分工

声明 `sandbox_unit_tests_exit_zero` 的研发节点由 Codex 在工作区编写代码和真实测试。两端只对齐相对路径。编辑环境不保证提供 `CREWOS_TEST_TMP`，也可能禁止监听回环端口。研发应在写齐产物、完成静态检查后结束当轮，由执行器把这批文件送入无网 Docker。收到真实失败摘录后再定点修复。恢复完整草稿时先检查已有代码，无需为提交而改写。审计退回和人工打回的改动要求保持有效。

Codex 连续调用工具时会重复发送先前的输出。父进程最多接收 512 KiB 的本地 JSON，先检查完整输入与工具权限，再按网关实际转发的 UTF-8 字节数判断。转发上限仍为 256 KiB，费用预留不变。超出时，仅缩短可识别的旧成功命令回显，保留首尾、原始字节数和重新读取提示。最近一轮工具结果、失败诊断、调用参数、推理、用户消息和审批约束均保留。工作区中的文件与实际测试回执始终是校验依据。无法安全缩短时在写入计费意图前拒绝。

编辑命令失败不能代替正式测试结果。未成功结束的回合不得发布草稿。中转若在发出请求前明确拒绝超出 256 KiB 的请求体，失败回合保留 `CODEX_RELAY_BODY_TOO_LARGE` 和既有费用，不能靠错误正文猜测原因，也不自动重试。通用回合失败仍报 `CODEX_TURN_FAILED`。出口结算、发布校验、独立审计和人工关口不变。

`test/codex-app-server-executor.test.ts` 在隔离的 JSON-RPC 子进程中检查交接提示、草稿恢复、实际调用沙箱的顺序和超限后的结算。它使用本地模型响应与测试替身，不能证明真实项目已通过。

## Step 5 · 彻底退场手写 Messages 执行器（施工契约）

手写 Messages 角色执行器及其独立实模预检脚本、临时离线测试桥和研发角色模型覆盖环境变量已全部删除。协议、CLI doctor、服务准入与工作流不再接受该旧 runtime；内置团队包与标杆包的角色统一迁至 `pi`（标杆包研发角色随后在 Step 6 迁至 `pi`）。`public-error.ts` 移除旧执行器专属错误码，保留 `PI_*` 及讨论/评测使用的通用 `MODEL_*` 诊断码。`model-chat.ts`、`channel-discussion.ts`、`role-discussion.ts` 与 `model-pricing.ts` 继续服务于经网关的群聊与角色讨论，不被删除。`scripts/check-removed-runtimes.mjs` 新增退役守卫，禁止旧执行器标识符回流。

## Step 4 · 默认 Pi 与群聊／评测网关切换（历史实施）

正式默认包与 CrewForge 新包声明 `runtime: pi`。业务服务启动时须先取得 Pi 网关和出口账本的健康、持久性准入；缺少配置或服务不可用时明确失败。

常驻业务与管理员服务运行在宿主机。Docker 对只接 `internal: true` 网络的容器不会实际发布宿主端口，因此用不持凭据的回环入口容器将宿主机 `127.0.0.1:18080` 转发至内部 Bifrost `8080`；出口记账件控制 API 默认发布 `127.0.0.1:18081`。两个端口不得绑定公网地址。Bifrost 仍只接 `model-internal`，不能直接访问供应商公网；入口容器只能将请求转发回 Bifrost，真实供应商密钥仍只在出口记账件。宿主调用须携带短期虚拟密钥和 lease 令牌。Compose 静态检查和 CI 容器检查须核对实际发布的入口端口及 Bifrost 的隔离。

群聊回合、项目角色讨论、工坊评测 job 与 CLI 正式评测分别领取 `callerType: chat` 或 `eval` 的短期 lease；申请携带唯一调用身份、单次请求字节和输出 token 上限、总请求数与可用预算。父进程只把一次性虚拟网关密钥和 lease 头用于 Bifrost `/v1/responses`，真实供应商密钥仍只在出口记账件。响应正文供业务处理，费用和用量仅从该 lease 的 `completed` 出口回执核定。缺失、`started`、`unknown`、序号不符或响应与回执不符时保留未知状态并阻断完成；失败后查询已完成回执以保存已知费用。CLI 离线替身必须明确标为离线，不生成可冒充正式网关评测的报告。

本轮只做本地合成上游和 CI 门禁；Lima guest、真实供应商付费调用及飞书现场验收留待部署步骤。

状态：部分：手写 Messages 执行器与原生编码桥均已删除，团队包、群聊和正式评测统一经 Pi 网关与出口账本运行。供应商 failover 与多提供商治理未做。

## Pi 网关接线与准入（本次实施）

正式 Pi attempt 由服务端为锁定的 `opencode-go/gpt-6-luna` 申请出口 lease，预算取项目单步上限、项目剩余额度、节点上限与出口全局护栏的最小值。Bifrost 模式再为本 attempt 签发只允许这一模型的短期虚拟密钥；Pi SDK 只持父进程本地 Responses broker 的随机 capability。父进程将模型请求送到 Bifrost 的 `/v1/responses`，携带租约头；Bifrost 用内部令牌转发到出口记账件。直接记账件模式只用于集成测试。Pi 与父进程均不取得真实供应商密钥，该密钥仅在出口记账件。

出口记账件先以 FULL 同步事务写 `started` 和 `dispatched`，再唯一外发；完整 JSON/SSE 终态的 `usage.opencode.list_cost`、token 与状态在响应返回前入账。父进程逐次查询 lease 回执，以出口账本而非 Pi SDK、Bifrost 估算或 HTTP 响应中的费用作持久 attempt 结算；本地回执和账本的请求序号、费用、用量须一致。断连、取消、超时、502 或缺终态时不自动重派，已完成回执的费用仍计入，未闭合请求保持 `unknown` 并阻断重试。Pi 的旧 `$0.30` 临时上限移除，仍须在每次请求前满足 lease 预留及项目／节点预算。

历史步骤只在显式选择 Pi 且网关、账本控制端配置完整有效时装配 `DurableRuntimeExecutor('pi', ...)`；缺失配置以稳定错误码拒绝，路由不降级。Step 4 已把默认团队包和造队模板切至 Pi。离线集成测试只证明合成上游与账本契约，不能代替锁定 Bifrost 容器、Linux guest、真实供应商和飞书现场验收。

离线 harness：`test/pi-durable-attempt.test.ts` 用真实 Pi 1.7.0 SDK 完成两轮工具往返，并通过本地出口记账件核对逐次 SSE 回执；另用合成 Bifrost 门面验证虚拟密钥、模型别名与 lease 头，覆盖 JSON/SSE 精确费用、超过旧 `$0.30` 上限的合规节点、预算零外发、EOF、上游 502、取消及本地尾行丢失后的账本费用恢复。`test/egress-ledger.test.ts` 验证空 lease 重签时令牌轮换，已有请求后拒绝重签。清理 `dist/` 后 `npm ci`、`npm run check`、`npm run check:clean-runtimes`（528 文件）、`npm test`（746 通过、1 项仅限 Linux POSIX ACL 测试跳过）及 `npm audit --omit=dev`（0 条生产依赖漏洞）通过；这些不是实际 Bifrost 容器或付费供应商现场证据。

## Pi 接管前缺口修补（本分支，离线实现）

该历史轮次只补 Pi 执行器的受控 Wiki 检索、稳定公开错误码，以及工具参数诊断、截断输出分块提示和文档投递自述拦截断言。当时 Pi 仍走旧中转并保留 `$0.30` 限制；其后的网关接线见上节。

生产依赖审计：`@earendil-works/pi-coding-agent@1.7.0` 继续精确锁定；将 `cross-spawn` 全树覆盖为 `7.1.2`，并将 Pi 子树的 `minimatch` 覆盖为 `11.0.10`，均保持原依赖的主版本。`npm ci` 后 `npm audit --omit=dev` 从 4 条（3 critical、1 high）降为 0 条；完整开发依赖审计尚有 5 条告警，不计入本次生产依赖结果。Pi 私有会话、禁用内置工具及扩展、真实 SDK 对本地假供应商的首轮请求均有离线测试。安全版本依据：[cross-spawn 官方修复公告](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)、[minimatch 官方公告](https://github.com/isaacs/minimatch/security/advisories/GHSA-hqmv-qgp3-jx75)。

2026-12-06 离线回执：变基至已合入 #100 的 `origin/main` 后清理 `dist/`，`npm ci`、`npm run check`、`npm test`（738 通过、1 项仅限 Linux POSIX ACL 测试跳过）与 `npm run check:clean-runtimes`（527 文件）通过；Pi 定向测试包含截断回复的分块纠错、参数类型诊断、文档投递自述拦截及真实 SDK 首轮请求体上限。CI / CD candidate 与现场验证分开记录于 PR。

## 出口记账件候选（2026-12-05）

Bifrost v2.4.0 仅接 `model-internal` 网络，用内部令牌向 `model-ledger-egress:8081` 发送请求；出口记账件独占真实 OpenCode Go 密钥，接内部网络与 `model-egress`，并用私有持久 SQLite WAL 账本保存 lease 与逐请求回执。控制面以后在每次 attempt、群聊回合或评测 job 前签发随机 lease；lease 绑定调用方、项目、节点、attempt、有效预算、请求数与模型。Bifrost 的 `x-bf-eh-x-crewos-lease` 透传必须由锁定镜像在 CI 中验证非流式与流式 Responses，未通过不得接入运行时。

账本按「预算预留 → FULL 同步事务写 `started` → 持久标记 dispatched → 唯一外发 → 完整读取原始 JSON/SSE 终态 → FULL 同步事务写回执 → 返回 Bifrost」执行。外发前填充并限制 `max_output_tokens`，拒绝可引用远程图片或文件的输入，保持基于请求字节数的预留口径有效。断连、缺费用、非完成、超时及取消都锁定 lease 为 `unknown`；Bifrost 收到完整 502，同 lease 后续请求被 409 拒绝。原始上游回包只在有界内存中解析并返回，不持久保存正文；账本只保存用量、成本、状态和摘要。预算候选取项目单步上限、剩余项目预算、节点上限与全局护栏的最小值，团队包单步默认值为 $0.45；本轮不改变现有执行器内的 $0.30 限制或其调用路径。

证据分层：离线单测验证状态机与解析；CI 使用锁定 Bifrost 容器和本地假上游验证网络、头透传与七项账本断言；本轮不在 guest 安装服务，也不进行飞书或付费上游现场验收。部署和复现入口见[模型网关部署模板](../reference/model-gateway-deployment.md)。

## 2026-12-05 统一网关决定与本轮范围

后续统一网关选 Bifrost。第一版仅登记 OpenCode Go 的 `gpt-6-luna`，不配置备用模型；新增服务商必须有可核对的供应商费用凭证，不能仅凭本地价格估算通过准入。Bifrost 负责协议转换和网关访问控制，CrewOS 根据角色与场景从版本化清单选模型。具体选择、合成验证和账本门禁见[决策记录](../implementation/model-gateway-bifrost.md)。

模型清单 `config/models.json` 提供静态校验和纯函数选模；当前服务仍读旧环境变量，直到后续运行时 PR 才切换。密钥字段只登记环境变量名，不存凭证；独立部署文件不改变现有调用地址、模型和计费。

PR #98 在独立 Compose 中锁定 Bifrost v2.4.0 镜像摘要；本轮复用其 `useLedgerEgress` 选项，将 Bifrost 的唯一上游改为内部记账件。配置和模型参数由已校验清单生成，本地价格表只作网关估算与断网启动依赖，供应商 `list_cost` 才是结算凭证。只保留一个 OpenCode Go 路由、`max_retries=0`、无 fallback；账本模式关闭 `send_back_raw_response`，真实密钥只传记账件容器。部署模板不向现有执行器提供 URL 或访问令牌，**本 PR 不启动付费流量**。

付费流量切换前，账本门禁必须证明每次物理外发前持久 intent、逐次 `fsync` 回执、断连不多发、`usage.opencode.list_cost` 可核对；仅靠 Bifrost 的虚拟密钥限额和异步日志不能替代这些保障。网关配置与日志库后续持久化，原始回包只为提取费用凭证而受控留存。本轮的清单单测与 `npm test` 只算离线证据，不等于沙箱、飞书、Docker 或 guest 现场验收。

## Spec

项目文档写作采用单一维护的[交付规范](../reference/project-document-standard.md)。正式 Messages 节点只针对本节点声明的 `.md` 产物注入有版本的写作摘要，JSON、源码及机器首行契约保持各自格式。摘要随构建复制，缺失或标记不合法时在模型请求前失败；不额外调用模型，不以提示词注入宣称内容或视觉已验收。旧项目产物不自动重写；Pi 等后续执行器接入时需保留同一规范来源。

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L3，里程碑 M1，目标源码 `runtime/model-proxy.ts`。
- **责任与外部契约**：根据角色/场景选择已登记模型；以后如启用有上限的重试、failover 或运行时热调，须先通过逐次记账门禁并留审计；首版无备用。
- **依赖边界**：仅依赖协议层和已验收的上游模块；与飞书、模型、Docker 等外部系统的交互必须通过显式适配器。

当前 Pi 使用父进程 `apps/server/src/agents/model-response-broker.ts`，经 Bifrost 与出口记账件转发；密钥只在出口记账件。每次外发先持久化 intent，再由适配器持久化回执并核验费用。缺完整用量时保持 `unknown`，不得自动重派。

## Plan / Tasks

1. 清单 PR 已校验费用凭证声明、用途/备用链一致性及角色/场景解析；不接运行时。
2. PR #98 部署锁版本 Bifrost 模板与持久配置/日志库；本轮在其后加入独立持久出口账本并通过 CI 合成容器检验逐次门禁。两轮均不接现有运行时；真实现场部署与切流另行验收。
3. 各运行时逐个迁移并分别做离线和现场验收；原生编码桥及其套接字桥已于 2026-12-06（Step 6）删除，父进程 broker 继续服务 Pi，其中 `ACP_BROKER_*` 结算拒绝码作为已落盘回执与 attempt 的线上标识保持不变。

### 既有 Pi 与 Messages 实施记录

### Pi PR1 · 独立执行器

从已关闭的 PR #13 提取 Pi 角色执行能力，按当前 `RoleExecutor` 和三参 `RoleToolWorkspace` 契约重新接线。精确锁定 `@earendil-works/pi-coding-agent@1.7.0` 与 `typebox@1.4.3`。每个节点创建内存会话和私有临时目录，只注册 CrewOS 显式工具；`load_skill`、声明输入、当前角色草稿、声明输出及固定测试命令均受本节点围栏约束。模型用量以供应商回执或已核实的 OpenCode Go 价格计算，未知费用阻断，失败与取消保留已知费用；限轮、限工具、限时与预算熔断在执行器内生效。

本 PR 只提供可直接调用的执行器及离线协议测试，不修改运行时路由、服务准入、工作流、持久 attempt 或部署配置。后续 PR2 处理持久 attempt／费用结算，PR3 处理 Pi 显式服务准入与按角色选运行时的接线；本轮通过测试不表示 Pi 已在业务流程中启用，也不表示模型、飞书或 Docker 已现场验收。

Pi PR2 使用父进程通用 Responses 中转取得逐请求 `usage.opencode.list_cost` 凭证，并由持久 attempt 结算；PR1 的 `message_end` 价格估算仅保留在独立测试替身路径，不充当持久结算证据。本轮补预算重启草稿绑定、上轮沙箱失败的未发布草稿提示、独立审计 `BLOCK` 的证据与分轮纠错提示，以及可复核的回执日志。Wiki 检索引用需在 PR3 的服务接线中与项目锁定的 Wiki 来源和权限一同验证；未完成前不得声称 Pi 上下文与正式 Messages 路径完全对齐。

PR2 离线证据：在最新 main 基线清理 `dist/` 后 `npm test` 775/775 通过；真实 Pi SDK 向本地中转完成两轮工具往返，第二次请求携带超过 64 KiB 的历史，本地假供应商费用回执是唯一持久结算来源。未装配服务、未请求付费模型，也没有真实飞书、guest/Lima 或 Docker 现场验收。

审核修订明确 Pi 的中转单次请求体上限为 256 KiB，并随上限提高费用预留；执行器提示词上限仍独立约束首轮请求，完整历史在后续轮次可能继续增长。取消或超时会断开在途 HTTP 请求，缺终态的请求保持 `unknown`。PR3 在 Pi 未有核账路径或人工处置规程前不得启用它；统一模型网关另行设计，本 PR 沿用父进程中转。

PR #93 审核后的修正：Pi 1.7.0 内存设置显式关闭自动压缩、自动重试和缓存预热，避免 `compaction_end`、`entry_appended` 的额外模型费用绕过 `message_end` 计费；真实 SDK 离线用例读取设置断言。所有声明工具标记顺序执行，同轮 `test` 与源码编辑按 Pi 的批次语义测试，防止旧源码测试通过后新源码被误报通过。工具事件每次执行有独立去重 nonce、供应商工具 ID 限长；内部预算熔断会取消在途沙箱测试，取消时等 Pi 会话完成用量回收再卸载监听。

Pi 的独立上下文已覆盖所有 `human_gate` 的返工判定、直接打回后的已发布产物原文字节比较、群聊消息与立项背景、已解析附件来源、同源码沙箱失败诊断，并复用共享 `readGatewayBaseline` 读取返工基线；固定 Docker 测试前执行 `sandbox.preflight`。这仍不是完整 F2 上下文对齐：现有角色上下文实现还包含上轮未发布草稿的返工提示、审计角色的细化证据来源与分轮报告协议，以及 Wiki 检索引用验证，Pi 未逐项复用这些语义。PR2–PR3 接线前需补齐并核验；持久 attempt、预算重启草稿绑定与费用结算归 PR2，本 PR1 移除了执行器的预算重启声明，不以本轮离线用例证明跨 attempt 恢复。

依赖风险：2026-12-05 在本分支执行 `npm audit --omit=dev` 得到 4 条生产依赖告警（3 critical、1 high），main 为 0 条。来源是 Pi 1.7.0 嵌套锁定的 `cross-spawn@7.0.6` 与 `minimatch@11.0.3`；前者的命令／参数注入公告限定 Windows 执行场景（[GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)、[GHSA-m6qr-m48x-3xhh](https://github.com/advisories/GHSA-m6qr-m48x-3xhh)、[GHSA-w3gc-668g-rf8f](https://github.com/advisories/GHSA-w3gc-668g-rf8f)），后者涉及长通配模式的计算／内存耗尽及 `escape()` 匹配偏差（[GHSA-cf2h-pxjq-68xw](https://github.com/advisories/GHSA-cf2h-pxjq-68xw)、[GHSA-hqmv-qgp3-jx75](https://github.com/advisories/GHSA-hqmv-qgp3-jx75)、[GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4)）。Pi 当前未装配到服务，仓库 Linux 常驻路径不触发 Windows 条件；后续接线仍需按实际调用面复核，PR1 不改上游锁定依赖或添加 overrides。

早期五角色 MVP 曾使用环境变量做显式角色模型覆盖；每次模型请求及费用事件记录实际模型。真实联调表明高上下文研发修复与审计对模型延迟/价格的要求不同，审计超时必须停在原节点，不能自动按另一模型猜测输出或假报完成。供应商 failover、429 指数退避和管理员热调仍属于本模块后续工作。

本轮计费修复：服务商返回有效 `usage.cost` 或 `usage.opencode.list_cost` 时以其为准。缺失费用时，仅对 OpenCode Go 已核实的精确模型 ID 使用内置每百万 token 单价，按普通输入、输出、缓存读取及缓存写入分别计算；`gpt-6-luna` 按 272K 上下文档位选价。缺 token 用量、未知模型或非 OpenCode Go 端点必须明确阻断并记录未定价风险，绝不记作 0。价格核查日期 2026-11-29，来源：[OpenCode Go 官方模型价格接口](https://opencode.ai/inference/go/v1/models)：`gpt-6-luna` ≤272K 为 input $0.10/output $0.50/cache read $0.01/cache write 30 分钟 $0.125、12 小时 $0.25；>272K 为 $0.20/$0.75/$0.02，cache write 30 分钟 $0.25、12 小时 $0.50；`kimi-k3.1-pro` 为 $2.00/$10.00/$0.20/$2.00。当前 Messages 用量回执未提供缓存写入时效，兜底一律用较高的 12 小时价，避免低估；若服务商回传费用则优先用回传值。此兜底是保守估算，服务商账单仍是最终口径；价格变化须版本化更新与回归。

项目急停使用项目级 `AbortController` 向模型请求传播信号；超时与用户 `/stop` 分别记录。取消后不得发布产物、覆盖 `stopped` 状态或悄悄丢弃已知的先前请求费用。

PR06 开发期 Messages 适配器遵循 [Claude 官方工具往返协议](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)：模型可自行选择 `load_skill`、`read_file`、`write_file`、`edit_file`、`submit_questions` 和 `test`，每轮所有 `tool_use` 逐个执行，再在同一条用户消息中回传匹配的 `tool_result`。内核只允许本节点技能、声明的输入及输出、当前角色 scratch；`test` 固定运行该节点声明的无网 Node 测试命令，不接受模型传入命令。全部技能已加载、输出已写入隔离草稿，且需要时测试通过后，`end_turn` 才算完成。默认上限为 24 轮、48 次工具、10 分钟；节点可用 `agentLimits` 收紧，费用还受项目单步和总预算限制。越权、未知工具、重复 ID、超限与取消立即中止；可修正的内容或测试错误最多反馈 4 次。模型及工具产生的已知费用在失败时仍入账，事件仅记录目标、摘要与哈希，不记录正文。此适配器不代表 ACP 已验收。


**文档交付状态边界**：模型只生成节点声明的产物，不能在产物正文中断言本节点或下游已/未访问、修改、同步或发布飞书及其他外部文档。`syncFeishuDoc` 只表示工作流发布事务完成后由文档投递器尝试同步；同步成功或失败以投递事件与回执为准。需求中的业务边界（例如“首期不接入第三方平台”）仍可正常写入。对于声明同步的 Markdown 产物，模型结束前检查与文档形成近邻谓宾或介宾关系的执行状态自述并给最多 4 次 `edit_file` 返修机会；工作流在正式发布前、产物修订快照准备前用同一高置信规则兜底，违规时不写书签、修订版本或投递意图，也不调用远端。该规则不能穷尽所有自然语言表述，实际同步仍以系统回执和远端读回为准。

## Harness 验收

2026-12-05 出口记账件候选：清理 `dist/` 后本地 `npm test` 为 789/789；[CI 合成容器门禁](https://github.com/pengcong2020520/crewOS/actions/runs/47535582263)在锁定 Bifrost v2.4.0 与本地假上游上输出 `LEDGER_GATE_7_OK`，覆盖 Responses 非流式／流式头透传、七项账本断言与 Bifrost 公网／真实密钥隔离。[CD candidate](https://github.com/pengcong2020520/crewOS/actions/runs/47535586169)打包通过。这些是离线与 CI 合成环境证据；未安装 guest、未连接真实 OpenCode Go 或飞书、未切任何运行时付费流量。完整门禁口径见[部署参考](../reference/model-gateway-deployment.md)。

2026-12-05 Bifrost 部署模板：`npm run build && node --test dist/test/model-gateway-config.test.js` 5/5，清空 `dist/` 后 `npm test` 786/786；配置生成与 `gateway-check --offline` 通过，Docker Compose 使用 `/dev/null` 作环境文件、仅注入合成变量时 `config -q` 通过。这些是本机离线与静态模板证据；Docker 假上游 CI、guest 持久卷和真实服务状态须另看各自回执，本轮未切付费流量。

2026-12-05 模型清单 PR：`npm run build && node --test dist/test/model-manifest.test.js` 6/6，通过合法清单、缺/假费用凭证服务商、跨用途及循环 fallback、五个既有角色和场景解析；清空 `dist/` 后 `npm test` 781/781。`verified` 是清单条目的人工核对日期，不代表本 PR 请求过真实模型；这些均为离线证据，不构成沙箱或现场验收。

2026-12-05 Pi PR1 初版：`npm ci`、清空 `dist/` 后运行 `npm test`，728/728 通过；`npm run build && node --test dist/test/pi-agent-executor.test.js`，13/13 通过。审核修订后清空 `dist/` 再运行 `npm test`，742/742 通过；`npm run build && node --test dist/test/pi-agent-executor.test.js`，27/27 通过。复核又补强单个超长工具 ID、可控取消后用量和裸 API key 脱敏用例，定向 28/28、清空 `dist/` 后完整 `npm test` 743/743 通过；对构建产物临时移除各自守卫时三项定向测试分别失败，随后重新构建恢复。这些是离线协议证据；Pi 仍未装配进路由，也没有真实模型、飞书或 Docker 现场回执。

写作规范接入的自动化覆盖唯一标记、版本与 UTF-8 上限、独立编译目录和 cwd、丢失／损坏标准零模型拒绝及混合 JSON/Markdown 契约；完整回归 373/373。该结果证明提示接线与资产打包，不证明模型内容或视觉已达标，见[本轮证据](../archive/acceptance/2026-12-03-project-document-quality.md)。

原始规范的“429 切备用、双端失败及管理员热调”仍是未来验收目标；首版只有一条模型路由，不启用上述行为。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。

PR06 定向 harness 覆盖多轮读、写、改、测，越权路径、未声明文件、未知工具、重复 ID、轮数与费用上限、取消传播，并运行完整 `npm test`。这些离线回执不能替代真实模型与飞书验收。

文档交付状态 harness：模拟模型首稿错误地写“本次未修改外部文档系统”，确认草稿返修、产物无该句、只记脱敏错误码；注入直接执行器绕过模型预检，确认正式发布前被拒，书签与文档 outbox 不变、远端零调用；合法的“首期不接入第三方平台”范围说明必须通过。真实飞书验收需核对文档正文与独立的同步回执一致，不把模型自述当成同步证据。

2026-11-29 本地回归：`npm test` 85/85 通过；直接工具循环用模拟 Messages 响应和沙箱替身完成失败测试→局部编辑→复测通过，另覆盖遍历、未声明输入、符号链接、任意命令、重复 ID、调用/轮数/时长上限与测试中取消。

早期手写执行器的实模预检脚本已随 Step 5 退役删除，历史复跑记录保存在归档目录；当前网关连通性预检改用 `npm run crewpack:preflight` 与出口账本门禁。


预检首先暴露 `read_file` 的声明缺口：没有上游产物的 `clarify_scope` 仍向模型展示 `scope=input`，真实模型尝试读取后被守卫以 `TOOL_INPUT_NOT_DECLARED` 拒绝。现按 `dependsOnArtifacts` 生成可用 scope；节点无上游时不展示 input，同时保留执行时的越权拒绝。定向测试核对请求 Schema，真实复跑结果见[预检记录](../archive/implementation/model-tool-loop-live-preflight-2026-11-29.md)。

PR08 现场又发现架构师把当前输出 `system_spec` 作为 `read_file(scope=input)` 读取：工具的 `artifact_id` 枚举同时列出输入与输出，执行守卫拒绝正确，但它被当作不可恢复越权，节点立即失败。已声明的本节点 output 错用 input scope 时应返回可修正的 `TOOL_SCOPE_MISMATCH`，指出先 `write_file(scope=output)` 后才能读；真正未声明的 artifact 仍立即拒绝。已声明 output 在隔离草稿尚未写入时也要返回可修正的缺文件指引。模型最多得到既有 4 次纠错机会，权限边界保持不变。

PR16 飞书实测中，研发角色读完较长契约后，第一次回复就触到单次 `max_tokens: 16000`；执行器原本只接受 `end_turn` 与 `tool_use`，直接以 `MODEL_STOP_UNSUPPORTED: max_tokens` 让节点失败（已计费 $0.199）。截断回复里的工具输入可能不完整，不能执行。现改为：丢弃该轮且不回放，记录 `agent_output_truncated`，在最后一条 user 消息后附加拆分写入指引（`write_file` 写前一部分并以唯一占位结尾，再用 `edit_file` 逐段替换），计入同一组 4 次可恢复失败，超过后以 `AGENT_OUTPUT_TRUNCATED_LIMIT` 失败并保留费用。回归覆盖：截断轮的写入不落盘、后续请求消息角色序列不变、指引出现在最后一条 user 消息、连续截断达到上限。

同一项目预算重启后的新一轮里，研发模型先后 5 次以 `scope=input/output` 调 `read_file` 却没给字符串 `artifact_id`，节点以 `AGENT_TOOL_FAILURE_LIMIT: TOOL_INPUT_INVALID: artifact_id` 失败（$0.174）。回给模型的错误不说明收到了什么，模型在一轮里并行重复了 4 次；拒绝事件的 `reason` 又总是取到 `Error:` 前缀，且不记录参数，事后无法判断模型传了什么。现在错误写明“缺少该字段”或实际类型（如 `array`），读文件时列出可选 artifact 并提示一次只读一个；拒绝事件记录真实错误码与参数形状（键名与类型，不含值），`target` 只记字符串。回归覆盖数组和错误键名两种输入，并确认事件不含产物 ID。
