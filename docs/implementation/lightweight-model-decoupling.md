# Phase 1 · PR-1 · 轻量 3 元组模型解耦、3 级诚实计费与截断/诊断加固

日期：2026-12-06  
分支：`feat/lightweight-model-decoupling`

## 1. 轻量 3 元组接入与去供应商锁定

CrewOS 原先在模型清单（`packages/protocol/src/model-manifest.ts`）、Bifrost 配置生成（`packages/protocol/src/model-gateway-config.ts`）、出口账本（`egress-lease-store.ts` / `egress-ledger-proxy.ts`）和 Pi / Codex / 讨论 / 评测路径上硬编码锁定了 `opencode-go`、`opencode.ai`、`gpt-6-luna` 与 `usage.opencode.list_cost`。

本轮彻底解耦模型层，任意 OpenAI 兼容端点（本地 Ollama `qwen3:8b-local` / `qwen3-vl:2b-instruct`、vLLM、DashScope、DeepSeek、Gemini OpenAI 兼容端点、OpenCode Go 等）均只需 3 项即可接入：

- `MODEL_BASE_URL`：任意合法 `https://...` 或本机/容器宿主机/局域网 `http://...`（支持 `127.0.0.1`、`localhost`、`::1`、`host.docker.internal`、`host.lima.internal` 及 RFC1918 私网地址）。
- `MODEL_API_KEY`：仅停留在出口记账件（`EgressLedgerProxy`）边界内，绝不传入 `pi` 或 `codex` 子进程；针对无密钥本机端点（`127.0.0.1`、`localhost`、`host.docker.internal`、`host.lima.internal`）允许填占位值（如 `ollama`）或留空自动回退为 `local`。
- `MODEL_NAME`：任意合法模型标识（支持冒号/斜杠，如 `qwen3:8b-local`、`qwen-plus`、`glm-5.4`、`gpt-6-luna`），无硬编码白名单。

可选轻量按角色/用途覆盖（未设置时全部回退 `MODEL_NAME` 或 `config/models.json`）：

- `MODEL_CODING_NAME`（`coding` 用途与研发角色）
- `MODEL_CRITIC_NAME`（`critic` 用途与审阅/审计角色）
- `MODEL_VISION_NAME`（`vision` 用途与具备 `visionAccess` 的角色）

同时支持两种网关拓扑：

1. **Bifrost + 出口记账件模式**（默认，适合 Docker 容器隔离部署）：`deploy/model-gateway.compose.yaml` 为 `model-ledger-egress` 增加 `extra_hosts: ["host.docker.internal:host-gateway"]` 及 3 元组/单价环境变量透传，`gateway` 与 `gateway-loopback` 仍不持有任何上游密钥。
2. **直连轻量出口记账件模式**（`CREWOS_PI_GATEWAY_MODE=direct` 或未配置 `BIFROST_SETUP_TOKEN` 而提供 `CREWOS_PI_LEDGER_URL` + `CREWOS_EGRESS_INTERNAL_TOKEN` + `CREWOS_EGRESS_ADMIN_TOKEN`）：无需 Bifrost 容器即可对本地 Ollama 等端点启用完整的 FULL WAL 租约与逐请求结算。

`EgressLedgerProxy`、`ModelResponseBroker`、`PiAgentExecutor`、`scoped-model-gateway.ts` 与 `model-chat.ts` 现同时支持 `/v1/chat/completions` 与 `/v1/responses`；`PiAgentExecutor` 在未命中内置目录时通过 `ModelRuntime.registerProvider` 注册自定义 OpenAI 兼容模型。

## 2. 供应商中立的 3 级诚实费用结算

出口账本与本地中转移除对 `usage.opencode.list_cost` 的强制依赖，改为显式 3 级结算并持久写入 `egress_receipts.cost_source`：

1. **`vendor_receipt`**：响应 `usage` 包含精确供应商费用（`usage.opencode.list_cost` 或有限非负 `usage.cost`）；若存在 `usage.opencode` 但缺失合法 `list_cost` 仍 fail-closed 为 `unknown`。
2. **`configured_rate`**：若配置 `MODEL_INPUT_COST_PER_MILLION` 与 `MODEL_OUTPUT_COST_PER_MILLION`（可选 `MODEL_CACHE_READ_COST_PER_MILLION`），按标准 OpenAI Chat Completions（`prompt_tokens` / `completion_tokens`）或 Responses（`input_tokens` / `output_tokens`）精确计算 USD 费用。
3. **`unpriced_tokens`**：其余标准端点（如本地 Ollama）提取标准 token 计数并以 `status='completed'`、`costUsd=0`、`costSource='unpriced_tokens'` 诚实结算；若 HTTP 流中途断裂或缺失终态帧（`response.completed` / `finish_reason`），仍严格 fail-closed 记为 `unknown` 并锁止 lease。

## 3. 截断恢复与沙箱失败诊断加固

- `apps/server/src/agents/external-role-context.ts` 移除硬编码 `"4096 输出 token"`，改按配置的 `maxOutputTokens`（默认 `8192`）动态注入。
- `egress_receipts` 新增并持久化 `finish_reason` 与 `incomplete_reason`；当 `/v1/responses` 因 `max_output_tokens` 返回结构完整且含有效 `usage` 的 `status: 'incomplete'` 时，出口账本与 `CodexAttemptMeter` 正常结算该轮请求而不触发 `terminalFailure = true`，允许 Codex 在后续轮次继续完成任务。
- `WorkflowRunner`（`sandbox_test` / `audit_sandbox_test`）、`PiAgentExecutor`（`agent_tool_call` `test` 失败）与 `CodexAppServerExecutor`（`agent_tool_call` `codex_sandbox_test` 失败）在无网沙箱测试失败或超时时，于 `project_events` 载荷写入经过凭据与宿主路径脱敏、严格有界（`<= 4096` 字符）的 `failureExcerpt`。

## 4. 本机 Ollama `qwen3:8b-local` 实测结果（$0 本地模型）

2026-12-06 在宿主机对运行中的本地 Ollama（`http://127.0.0.1:11434/v1`，`MODEL_NAME=qwen3:8b-local`，`MODEL_API_KEY=ollama`，`$0` 无外部付费调用）执行真实端到端验证（临时目录已清理）：

1. **`model-chat` 经 `EgressLedgerProxy`（`/v1/chat/completions`）**：
   - 响应：`OK`
   - 账本回执：`status=completed`，`costSource=unpriced_tokens`，`estimatedCostUsd=0`，`inputTokens=1711`，`outputTokens=6`，`finish_reason=stop`
2. **`PiAgentExecutor`（真实 `@earendil-works/pi-coding-agent@1.7.0` SDK + `DurableRuntimeExecutor` + `WorkflowRunner`）经 `EgressLedgerProxy`（`/v1/chat/completions`）**：
   - 工具调用链：`write_file`（succeeded）→ `adopt_output`（succeeded）→ `pi_output_collect`（`scope_brief`，succeeded）
   - 产物落盘与发布：`workspace/<projectId>/artifacts/brief/scope-brief.md` 内容为 `# 范围简报 - 本地千问工具调用实测通过`
   - 持久 attempt 与工作流状态：`projectStatus=waiting_gate`（`gate_kickoff`），`attempt.state=settled`，`cost_known=1`，`cost_usd=0`，累计 `input_tokens=7395`、`output_tokens=196`、`cache_read_tokens=0`
   - 出口账本 3 轮逐次 FULL WAL 回执：
     - ordinal 1：`completed`，`unpriced_tokens`，`2319` in / `66` out，`finish_reason=tool_calls`
     - ordinal 2：`completed`，`unpriced_tokens`，`2456` in / `93` out，`finish_reason=tool_calls`
     - ordinal 3：`completed`，`unpriced_tokens`，`2620` in / `37` out，`finish_reason=stop`

边界说明：本机 Ollama 实测证明了 3 元组配置、出口账本、真实 Pi SDK 工具往返与产物发布链路在零供应商锁定下的端到端运行；不包含外部付费云模型账单、飞书现场长连接或 Linux guest 常驻验收。
