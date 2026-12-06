# 当前交接 · 运行时精简

本页记录当前代码路线。原始产品规范保存在[四册原文](../source/00-总览导航与阅读索引.md)，过去的现场证据保存在[历史验收](../archive/acceptance/)；两者不代表当前分支已部署到 Linux guest。

## 当前代码

- 默认正式团队包 `mvp-fullstack-crew@0.2.8` 与 CrewForge 新建模板已声明 `pi`。业务与管理员服务默认装配 Pi，启动时预检 Bifrost 和出口账本；配置缺失或预检失败即拒绝启动。已锁定旧包的项目仍按自身版本与哈希执行。
- 模块 04 的旧外部角色桥已从源码、依赖、示例配置及数据库 schema 移除；启动时幂等删除其专用会话表。标杆团队包仍为 `reference-only`，其角色声明已改为现存执行器。
- Pi attempt、群内轻量讨论、项目角色讨论和正式团队包评测已在代码中统一通过 Bifrost 与出口逐次记账件，以供应商 `list_cost` 回执结算。手写 Messages 执行器仍保留给历史包，退场属于下一步；Codex Harness 另行接入。顺序和原因见[运行时精简决策](runtime-simplification-2026-12-05.md)。

## 验证与现场边界

本分支的离线证据以 `npm ci && npm run check && npm test && npm run check:clean-runtimes && npm audit --omit=dev`、CI 与 CD candidate 为准。新增用例使用本地假供应商、Bifrost 门面和真实出口记账件，不能证明真实供应商账单、飞书或 Docker 现场。此 PR 未升级 Lima guest，也未执行付费模型调用；启用现场流量前须核对私有网络、密钥与账本持久卷，并按[网关部署说明](../reference/model-gateway-deployment.md)验收。
