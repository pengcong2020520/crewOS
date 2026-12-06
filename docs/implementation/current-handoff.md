# 当前交接 · 运行时精简

本页记录当前代码路线。原始产品规范保存在[四册原文](../source/00-总览导航与阅读索引.md)，过去的现场证据保存在[历史验收](../archive/acceptance/)；两者不代表当前分支已部署到 Linux guest。

## 当前代码

- 默认正式团队包 `mvp-fullstack-crew@0.2.8`、其余内置团队包（`mvp-brief-spec-crew`、`mvp-fullstack-ontology-crew`）、标杆包全部角色及 CrewForge 新建模板已声明 `pi`。业务与管理员服务默认装配 Pi，启动时预检 Bifrost 和出口账本；配置缺失或预检失败即拒绝启动。
- 模块 04 的旧外部角色桥、手写 Messages 角色执行器和原生编码桥运行时（原模块 12）均已从源码、脚本、协议 SDK、依赖、准入、示例配置与测试移除，并纳入 `scripts/check-removed-runtimes.mjs` CI 守卫；启动时继续幂等删除已退役的专用会话表与人工核账表。协议运行时白名单暂为 `harness` 与 `pi`；重型车道已更名为 `heavy`，当前没有角色使用。
- Pi attempt、群内轻量讨论、项目角色讨论和正式团队包评测已在代码中统一通过 Bifrost 与出口逐次记账件，以供应商 `list_cost` 回执结算。任何未闭合的 attempt 继续阻断负责人重试，不再提供人工核账放行入口。下一步为 Step 7 接入 Codex Harness；顺序和原因见[运行时精简决策](runtime-simplification-2026-12-05.md)。

## 验证与现场边界

本分支的离线证据以 `npm ci && npm run check && npm test && npm run check:clean-runtimes && npm audit --omit=dev`、CI 与 CD candidate 为准。新增用例使用本地假供应商、Bifrost 门面和真实出口记账件，不能证明真实供应商账单、飞书或 Docker 现场。此 PR 未升级 Lima guest，也未执行付费模型调用；启用现场流量前须核对私有网络、密钥与账本持久卷，并按[网关部署说明](../reference/model-gateway-deployment.md)验收。
