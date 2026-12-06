# 外部 Runtime 选择与配置参考

本页描述当前仓库仍可配置的外部执行器，即 Pi。该代码尚未升级到 Linux guest；本次变更的部署边界见[当前交接](../implementation/current-handoff.md)。

常驻拓扑为 Mac 控制端 + Linux 原生常驻单实例（共享 SQLite）。Pi 接入使用独立的 Bifrost 与出口记账件；真实供应商密钥仅在出口记账件，Pi SDK 只收到父进程本地 broker 的随机 capability。CI/CD candidate 不会自动升级常驻服务。

## 选择 Runtime 与配置模型路由

### 1. 启用开关与能力交集

- **`CREWOS_EXTERNAL_RUNTIMES`**：业务与管理员入口未设置时传入默认 `pi`，可选值只有 `pi`；未知或重复值将被拒绝。默认团队包、讨论与评测都依赖 Pi 网关，网关或账本配置缺失、预检失败会拒绝入口启动。
- **`CREWOS_HOST_ENVIRONMENT_FILE`**：`HostEnvironment` JSON 的 `runtimeCapabilities` 只能列出 `pi`，其他外部运行时名称会使宿主清单判为无效。Host JSON 本身不启动工具。
- **库存口径区分**：CLI 静态库存与在线服务库存不同；离线 harness 验证不可激活到正式服务。

### 2. 模型路由

Pi 的配置变量、是否必填及作用以[配置参考](configuration.md)为准。Pi attempt、讨论回合与正式评测分别申请绑定身份、模型、请求上限和预算的出口 lease，再用 `BIFROST_SETUP_TOKEN` 签发只允许 `gpt-6-luna` 的短期虚拟密钥。父进程 broker 把 Pi 的模型请求改写为 Bifrost 清单中的 `opencode-go/gpt-6-luna`，携带 `x-bf-eh-x-crewos-lease`；评测子进程只见本机回环适配器的临时令牌。Bifrost 用内部令牌及透传 lease 转发给出口记账件。费用和 token 逐次以记账件的 FULL 同步回执核对，不能从 Bifrost 估算或 Pi SDK 的 `message_end` 扣费。直接连接记账件只在离线测试夹具使用。

Compose 把不持凭据的 Bifrost 回环入口和记账件控制 API 分别发布在宿主机 `127.0.0.1:18080` 与 `127.0.0.1:18081`；运行 Pi 的业务与管理员进程通过这两个地址访问同一网关和账本。Bifrost 容器仍只接不能出公网的 `model-internal` 网络。代码准入和合成测试不等于 guest 上已完成部署或可切付费流量。

## 启动诊断与沙箱边界核对

### 1. 启动预检的证据边界

factory 启动只做**无模型预检**：Pi 检查网关健康与出口账本 WAL/FULL 设置。不开模型或 native agent 会话，不能用启动检查通过宣称真实工具链通过。

### 2. 隔离边界

- **Pi**：Pi 1.7.0 每节点使用私有内存会话、显式 CrewOS 工具和本地 capability broker。Pi 会话不持供应商、Bifrost 管理或出口账本管理令牌；broker 的每个出站请求受 lease、模型、工具 schema、请求体及输出上限约束。
- **验收范围**：真实飞书链路上的 Pi 验收按[当前交接](../implementation/current-handoff.md)记录的边界执行；物理主机故障、跨机恢复及其它供应商另验。

## 故障处置、恢复与发布门禁

### 1. 回执、`unknown` 止损与恢复

- **费用与回执**：实际外发、结束与取消均保留 attempt、供应商 `list_cost`、token 与持久回执。
- **`unknown` 处置**：一旦出现 `unknown` 需立即停止复派，不以 `/retry` 或重启绕过；仅保留已知部分费用，预算展示为「待核账」，不能当免费。Pi 会先尝试从私有回执补回已知费用；仍无法闭合的尝试继续阻断该节点的负责人重试。
- **正常恢复**：`result` 恢复复用已保存产物，但仍需经过 validator、独立 Docker、人审与 Docx 流程。

### 2. 发布门禁与剩余边界

- **能力边界**：Wiki 当前是锁定角色静态 Markdown 的本地字面检索，不是联网、向量库或可写知识库；原方案中的部分外部角色能力尚未实现。
- **已退役运行时**：2026-12-05 决定移除的原生编码桥（执行器、协议 SDK、套接字桥、容器预检脚本、人工核账 CLI 及其数据表）已全部删除，由 `npm run check:clean-runtimes` 阻止回流。旧库中的历史费用事件与 attempt 记录保留在项目账单中。决策与后续 Codex Harness 计划见[运行时精简决策](../implementation/runtime-simplification-2026-12-05.md)，当时的施工记录见[模块 12 归档](../archive/implementation/12-acp-adapters.md)。

## 关联模块文档

- [Durable Workflow](../modules/08-durable-workflow.md)
- [Agent Wiki](../modules/18-agent-wiki.md)
