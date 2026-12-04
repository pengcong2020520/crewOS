# 外部 Runtime 选择与配置参考

> 本轮运行代码收束于 `main` 合并提交 `bc21fa347bf40be7e661bc93c4b3102180eed3ee`；相同代码树已在 Linux guest `bc21fa347bf40be7e661bc93c4b3102180eed3ee` 常驻，业务与管理员库存包含 Messages、`openclaw`、`acp:codex`。后续文档提交不改变这次运行代码；P-0019 混合团队链及 P-0022 ACP 在途停止的真实范围见[现场记录](../archive/acceptance/2026-12-04-native-agent-wiki-acp-live.md)。

部署拓扑为 Mac 控制端 + Linux 原生常驻单实例（共享 SQLite）。业务进程与 admin 进程共用同一份 `.env.local` 与依赖目录，供应商密钥仅驻留父进程；CI/CD candidate 仅构建产物，不会自动升级本机常驻服务。

## 选择 Runtime 与配置模型路由

### 1. 启用开关与能力交集

- **`CREWOS_EXTERNAL_RUNTIMES`**：factory 环境变量，逗号分隔（仅支持 `openclaw`、`acp:codex`），默认空即保持 `Messages`；未知或重复值将被拒绝。
- **`CREWOS_HOST_ENVIRONMENT_FILE`**：已有 `HostEnvironment` JSON 入口新增 `runtimeCapabilities`（如 `["openclaw", "acp:codex"]`）。服务端仅取**宿主声明**与**实际配置库存**的交集；Host JSON 本身不授权也不启动任何工具。
- **库存口径区分**：CLI 静态库存与在线服务库存不同；离线 harness 验证不可激活到正式服务。

### 2. 本轮限定的供应商与模型路由

当前仅支持既有同一供应商 Go 配置（其他供应商不转发凭据）：

| 变量 | 允许值 / 说明 |
| --- | --- |
| `MODEL_BASE_URL` | `https://opencode.ai/inference/go/anthropic`（或 `/v1`、`/openai/v1`） |
| `MODEL_NAME` | `gpt-6-luna` |
| `MODEL_API_KEY` | 复用既有配置（不在文档或输出中展示值） |

固定实际 Responses upstream：`https://opencode.ai/inference/go/openai/v1/responses`。

## 配置运行时依赖与固定镜像

启用外部运行时的 CrewOS 父进程也须使用 Node `24.22.3`，不能只升级 Gateway 子进程；父进程持有的 broker 使用其全局 `fetch`。目录配置必须为绝对 canonical 路径（以下路径均为占位符）：

### OpenClaw（`openclaw`）

- `CREWOS_OPENCLAW_RUNTIME_DIR=/path/to/openclaw-runtime`：目录下 `node_modules` 固定 `openclaw` `2026.11.12` 与 `ws` `8.23.1`。
- `CREWOS_OPENCLAW_NODE_BIN=/path/to/private/node`：指向经官方 SHA 核验的私有 Node `24.22.3` 二进制。
- 应用内 Gateway client + protocol 固定 `2026.11.12`（`wire 4`）。
- Sandbox 镜像固定 `sha256:663d12b367ba9e5c02d82d0c30d3265c77db7d5a0d410f6c6abac2d9ab9fbde1`，不允许使用任意 tag。

### ACP（`acp:codex`）

- `CREWOS_ACP_RUNTIME_DIR=/path/to/acp-runtime`：目录下 `node_modules` 固定 3 个版本：`sdk` `2.12.0`、`codex-acp` `2.12.1`、`Codex` `0.172.0`（stable ACP `1`）。
- 固定 ARM64 Node 镜像：`node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54`，**不能直接在 x64/Mac 照搬**。

## 启动诊断与沙箱边界核对

### 1. 启动预检的证据边界

factory 启动只做**无模型预检**：检查版本号、路径、Docker rootless `cgroupv2`/`systemd` 与镜像存在性，**不开模型、native ACP 会话或 Gateway**。不能用启动检查通过宣称真实工具链通过。

### 2. 隔离模型对照（勿混淆两者证明）

- **OpenClaw Gateway**：每 attempt 启动独立私有进程与沙箱，仅开放 4 个文件工具、无 `exec`，供应商 key 留父 broker。rootless 兼容下 user `0` 映射 guest `501`，并非宿主 root。
- **ACP（Codex）**：实际运行 UID `65534`。实测内层 `workspace-write` 受 `bwrap` namespace 限制不可用；已准入的 `outer-container CodeMode` 使用内层 `fullaccess`，但外层保持无网、RO root、UID `65534`、`ALL` cap drop、`NNP`、精确 mount 与本次 UDS，每次经 `inspect` 确认后才交任务。原生工具目录固定 schema，不提供外网、MCP 或宿主凭据。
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

- **能力边界**：Wiki 当前是锁定角色静态 Markdown 的本地字面检索，不是联网、向量库或可写知识库；原方案的 OpenClaw 原生 ACP plugin、Claude 与 Hermes 与当前独立桥实现不同，不能宣称全部完成。
- **本轮发布验收**：业务与 admin 库存一致、无重复消费者；正式签名评测团队包已在 P-0019 完成真实模型工具、Wiki 来源、飞书审批/打回、文档、预览、停止、重启及费用核验后按 PR 顺序合并，并以主线部署复核。测试租户范围见[原生链验收](../archive/acceptance/2026-12-04-native-agent-wiki-acp-live.md)，其它环境仍按各模块门禁单独验证。

## 关联模块文档

- [OpenClaw Bridge](../modules/04-openclaw-bridge.md)
- [Durable Workflow](../modules/08-durable-workflow.md)
- [ACP Adapters](../modules/12-acp-adapters.md)
- [Agent Wiki](../modules/18-agent-wiki.md)
