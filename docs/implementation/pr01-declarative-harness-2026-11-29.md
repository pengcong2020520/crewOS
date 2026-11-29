# PR01 · 声明式引擎与团队包契约验收

日期：2026-11-29。范围：消除平台内核中为社区报名页联调写入的固定提示，以及工作流中的固定节点名、产物 ID、文件路径和测试数。业务约束由版本化 `workflow.yaml` 的 `instructions`、`validatorConfig`、`releaseEvidence` 提供；角色 Skill 保持独立。

## Harness

- `npm test`：52/52 通过。新增测试以重命名的节点、产物 ID 与路径运行完整范围关口、沙箱、独立审计、Docx 适配器和最终关口；两个沙箱调用均收到 YAML 声明的测试命令。
- 包加载前检查 validator 与 outputs、source node、role read/write grants 和发布证据的关联；缺失澄清题等旧契约问题不再推迟到运行时。
- 旧 `fullstack-product-crew` 标为 `reference-only`；doctor/归档 doctor 拒绝宣称其可执行，Runner 也拒绝启动该包。三套可运行包的版本已递增，避免新旧内容共用版本号。
- 本地 CD candidate 压缩包构建成功，并确认含工作流及服务源码、不含 `.env.local`、SQLite 或工作区数据。PR 上的 GitHub CI/CD candidate 结果以 Actions 记录为准。

本 PR 没有宣称 OpenClaw/ACP、飞书真实话题路由、模型兜底计价或项目级急停已完成；这些属于后续 PR。已有五角色飞书现场证据对应上一版本团队包，新版本的外部回归将在路由修复后按同一测试群复核。
