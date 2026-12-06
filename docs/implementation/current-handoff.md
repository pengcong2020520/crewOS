# 当前交接 · 统一网关与 Pi / Codex 双运行时

本页记录当前代码路线。原始产品规范保存在[四册原文](../source/00-总览导航与阅读索引.md)，过去的现场证据保存在[历史验收](../archive/acceptance/)；两者不代表当前分支已部署到 Linux guest。

## 当前代码

- 默认正式团队包 `mvp-fullstack-crew@0.2.8`、其余内置团队包（`mvp-brief-spec-crew`、`mvp-fullstack-ontology-crew`）及 CrewForge 新建模板保持 `runtime: pi`；标杆参考包 `fullstack-product-crew@1.0.4`（`reference-only`）已将 `fullstack-builder` 设为 `runtime: codex`。业务与管理员服务默认装配 `pi`，按需配置 `CREWOS_EXTERNAL_RUNTIMES=pi,codex` 时同时装配 `codex`（无网校验本地 `@openai/codex@0.172.0` 二进制并共用统一网关预检）；配置缺失或预检失败即拒绝启动。
- 模块 04 的旧外部角色桥、手写 Messages 角色执行器和原生编码桥运行时（原模块 12）均已移除并继续由 `scripts/check-removed-runtimes.mjs` 守卫阻止回流。协议运行时白名单为 `harness`、`pi` 与 `codex`；`WorkflowRunner` 将 `pi` 调度到 `standard` 车道、将 `codex` 调度到 `heavy` 车道，二者均经 `DurableRuntimeExecutor` 持持久 attempt 结算。
- `pi` attempt、`codex` attempt（经直接 `@openai/codex@0.172.0` App Server JSON-RPC 2.0 stdio 与父进程回环中转）、群内轻量讨论、项目角色讨论和正式团队包评测均统一通过 Bifrost 与出口逐次记账件，以供应商 `list_cost` 回执结算，运行时子进程零原始供应商密钥。任何未闭合的 attempt 继续阻断负责人重试。架构细节与偏离说明见[Codex App Server 架构记录](codex-app-server-runtime.md)及[运行时精简决策](runtime-simplification-2026-12-05.md)。

## 验证与现场边界

本分支的离线证据以 `npm ci && npm run check && npm test && npm run check:clean-runtimes && npm audit --omit=dev`、CI 与 CD candidate 为准。新增用例使用本地合成 JSON-RPC `app-server` 子进程、本地假供应商、合成 Bifrost 门面和真实出口记账件（`$0` 付费模型消耗），不能证明真实供应商账单、飞书或 Docker 现场。此 PR 未升级 Lima guest，也未执行付费模型调用；启用现场流量前须核对私有网络、密钥与账本持久卷，并按[网关部署说明](../reference/model-gateway-deployment.md)验收。
