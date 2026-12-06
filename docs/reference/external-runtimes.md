# 外部 Runtime 选择与配置参考

本页描述当前仓库仍可配置的外部执行器。该代码尚未升级到 Linux guest；过去的现场范围见[历史验收](../archive/acceptance/2026-12-04-native-agent-wiki-acp-live.md)，本次变更的部署边界见[当前交接](../implementation/current-handoff.md)。

既有 ACP 部署拓扑为 Mac 控制端 + Linux 原生常驻单实例（共享 SQLite）。Pi 接入使用独立的 Bifrost 与出口记账件；真实供应商密钥仅在出口记账件，Pi SDK 只收到父进程本地 broker 的随机 capability。CI/CD candidate 不会自动升级常驻服务。

## 选择 Runtime 与配置模型路由

### 1. 启用开关与能力交集

- **`CREWOS_EXTERNAL_RUNTIMES`**：factory 环境变量支持 `pi` 和 `acp:codex`；业务与管理员入口未设置时传入默认 `pi`。未知或重复值将被拒绝。默认团队包、讨论与评测都依赖 Pi 网关，网关或账本配置缺失、预检失败会拒绝入口启动。
- **`CREWOS_HOST_ENVIRONMENT_FILE`**：`HostEnvironment` JSON 的 `runtimeCapabilities` 可列出 `pi`、`acp:codex`。ACP 仍要求宿主声明与实际配置库存交集；Pi 准入以实际网关适配器及其预检为准。Host JSON 本身不启动工具。
- **库存口径区分**：CLI 静态库存与在线服务库存不同；离线 harness 验证不可激活到正式服务。

### 2. 本轮限定的供应商与模型路由

ACP 当前仅支持既有同一供应商 Go 配置（其他供应商不转发凭据）：

| 变量 | 允许值 / 说明 |
| --- | --- |
| `MODEL_BASE_URL` | `https://opencode.ai/inference/go/anthropic`（或 `/v1`、`/openai/v1`） |
| `MODEL_NAME` | `gpt-6-luna` |
| `MODEL_API_KEY` | 复用既有配置（不在文档或输出中展示值） |

固定实际 Responses upstream：`https://opencode.ai/inference/go/openai/v1/responses`。

Pi 的配置变量、是否必填及作用以[配置参考](configuration.md)为准。Pi attempt、讨论回合与正式评测分别申请绑定身份、模型、请求上限和预算的出口 lease，再用 `BIFROST_SETUP_TOKEN` 签发只允许 `gpt-6-luna` 的短期虚拟密钥。父进程 broker 把 Pi 的模型请求改写为 Bifrost 清单中的 `opencode-go/gpt-6-luna`，携带 `x-bf-eh-x-crewos-lease`；评测子进程只见本机回环适配器的临时令牌。Bifrost 用内部令牌及透传 lease 转发给出口记账件。费用和 token 逐次以记账件的 FULL 同步回执核对，不能从 Bifrost 估算或 Pi SDK 的 `message_end` 扣费。直接连接记账件只在离线测试夹具使用。

Compose 把不持凭据的 Bifrost 回环入口和记账件控制 API 分别发布在宿主机 `127.0.0.1:18080` 与 `127.0.0.1:18081`；运行 Pi 的业务与管理员进程通过这两个地址访问同一网关和账本。Bifrost 容器仍只接不能出公网的 `model-internal` 网络。代码准入和合成测试不等于 guest 上已完成部署或可切付费流量。

## 配置运行时依赖与固定镜像

启用 ACP 的 CrewOS 父进程须使用 Node `24.22.3`；父进程 broker 使用其全局 `fetch`。ACP 目录配置必须为绝对 canonical 路径（以下路径均为占位符）：

### ACP（`acp:codex`）

- `CREWOS_ACP_RUNTIME_DIR=/path/to/acp-runtime`：目录下 `node_modules` 固定 3 个版本：`sdk` `2.12.0`、`codex-acp` `2.12.1`、`Codex` `0.172.0`（stable ACP `1`）。
- 固定 ARM64 Node 镜像：`node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54`，**不能直接在 x64/Mac 照搬**。

## 启动诊断与沙箱边界核对

### 1. 启动预检的证据边界

factory 启动只做**无模型预检**：ACP 检查版本号、路径、Docker rootless `cgroupv2`/`systemd` 与镜像存在性；Pi 检查网关健康与出口账本 WAL/FULL 设置。不开模型或 native agent 会话，不能用启动检查通过宣称真实工具链通过。

### 2. 隔离边界

- **ACP（Codex）**：实际运行 UID `65534`。实测内层 `workspace-write` 受 `bwrap` namespace 限制不可用；已准入的 `outer-container CodeMode` 使用内层 `fullaccess`，但外层保持无网、RO root、UID `65534`、`ALL` cap drop、`NNP`、精确 mount 与本次 UDS，每次经 `inspect` 确认后才交任务。原生工具目录固定 schema，不提供外网、MCP 或宿主凭据。
- **Pi**：Pi 1.7.0 每节点使用私有内存会话、显式 CrewOS 工具和本地 capability broker。Pi 会话不持供应商、Bifrost 管理或出口账本管理令牌；broker 的每个出站请求受 lease、模型、工具 schema、请求体及输出上限约束。
- **验收范围**：新资源限额（`pids 128` / `256MB` / `1 CPU`）已通过零供应商原生夹具；P-0019 与 P-0022 已覆盖固定供应商路线的真实任务与在途停止，见[现场记录](../archive/acceptance/2026-12-04-native-agent-wiki-acp-live.md)。物理主机故障、跨机恢复及其它供应商另验。

## 故障处置、恢复与发布门禁

### 1. 回执、`unknown` 止损与恢复

- **费用与回执**：实际外发、结束与取消均保留 attempt、供应商 `list_cost`、token 与持久回执。
- **`unknown` 处置**：一旦出现 `unknown` 需立即停止复派，不以 `/retry` 或重启绕过；仅保留已知部分费用，预算展示为「待核账」，不能当免费。
- **正常恢复**：`result` 恢复复用已保存产物，但仍需经过 validator、独立 Docker、人审与 Docx 流程。

### 2. ACP 未知终账的人工核对

有官方请求级精确终账且能与本地唯一缺口对应时，可运行候选 `runtime:reconcile` CLI。在源码目录先执行 `npm run build`，再于活库的一致性副本上演练，并对活库 dry run；这两次 dry run 都只读。CLI 需要同会话最后一条已完整回执的官方 JSON、最终未知请求的官方 JSON、以及记录官方筛选页请求总数与末条顺序的私有 observation JSON。三份证据及本地 `receipts.jsonl` 都须由运行 CLI 的 UID 持有、模式 `0600`、不是符号链接。筛选页总数是操作者见证，原始 JSON 没有本地逐请求 ID；需另行复核供应商会话与本地顺序。

```sh
npm run runtime:reconcile -- dry-run \
  --db=/absolute/guest/data/crewos.sqlite --attempt=<attempt-uuid> \
  --workspace-root=/absolute/guest/workspace \
  --anchor=/private/anchor.json --final=/private/final.json \
  --observation=/private/session-observation.json \
  --session-count=<observed-count> --attested-by=<operator-id>

npm run runtime:reconcile -- apply \
  --db=/absolute/guest/data/crewos.sqlite --attempt=<attempt-uuid> \
  --workspace-root=/absolute/guest/workspace \
  --anchor=/private/anchor.json --final=/private/final.json \
  --observation=/private/session-observation.json \
  --session-count=<observed-count> --attested-by=<operator-id> \
  --plan=<dry-run-plan-sha256>
```

`apply` 在同一事务里重新核证据、原 attempt、费用与 plan hash，另记供应商补充费用；原 `unknown` 和回执保持原样。同一计划重复执行返回 `applied: false`。核账不会发起模型或改变项目关口；只有核账记录仍可复核时，负责人新的飞书 `/retry` 才能续跑。P-0019 的实际证据与限制见[ACP 现场记录](../archive/acceptance/2026-12-04-acp-live-stop.md)及[当前交接](../implementation/current-handoff.md)。

### 3. 本轮发布门禁与剩余边界

- **能力边界**：Wiki 当前是锁定角色静态 Markdown 的本地字面检索，不是联网、向量库或可写知识库；原方案中的部分外部角色能力尚未实现。
- **本轮发布验收**：业务与 admin 库存一致、无重复消费者；正式签名评测团队包已在 P-0019 完成真实模型工具、Wiki 来源、飞书审批/打回、文档、预览、停止、重启及费用核验后按 PR 顺序合并，并以主线部署复核。测试租户范围见[原生链验收](../archive/acceptance/2026-12-04-native-agent-wiki-acp-live.md)，其它环境仍按各模块门禁单独验证。

## 关联模块文档

- [Durable Workflow](../modules/08-durable-workflow.md)
- [ACP Adapters](../modules/12-acp-adapters.md)
- [Agent Wiki](../modules/18-agent-wiki.md)
