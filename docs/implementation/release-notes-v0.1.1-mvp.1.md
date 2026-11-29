# CrewOS v0.1.1-mvp.1

本预发布版修复飞书真实会话与离线工作流脱节的问题。默认测试入口把群消息送入 `WorkflowRunner`，由两个角色实际调用声明的 Skill/产物工具，经过范围书校验、负责人选项关口和架构契约交接。状态、费用和书签保存在 SQLite；工具失败、无费用或超预算不会发布该步正式产物。

飞书测试群已完成一条真人操作的两角色链路，现场证据见 `docs/implementation/mvp-tool-workflow-live-2026-11-29.md`；自动化回归为 39 个测试。压缩包包含编译后的服务、此切片团队包和本地配置示例，不含密钥或现场数据。解压后需 Node.js 24、`npm ci --omit=dev` 和独立配置的 `.env.local`，使用 `node --env-file=.env.local dist/apps/server/src/feishu-dev.js` 在测试群启动。

**范围限制：**本版 `done` 仅表示“协调官范围确认 → 人工关口 → 架构师契约”完成。原五角色研发、审计、飞书文档交付、OpenClaw/ACP、OS 沙箱和生产级远端副作用恢复仍未完成；不应作为完整产品 MVP 投产。
