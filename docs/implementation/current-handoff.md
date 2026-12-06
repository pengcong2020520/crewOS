# 当前交接 · 运行时精简

本页记录当前代码路线。原始产品规范保存在[四册原文](../source/00-总览导航与阅读索引.md)，过去的现场证据保存在[历史验收](../archive/acceptance/)；两者不代表当前分支已部署到 Linux guest。

## 当前代码

- 默认正式团队包仍使用 `messages-tool-use`；服务端仅在实际装配且宿主声明一致时启用 `acp:codex`。Pi 已有显式网关／出口账本准入和持久 attempt 的离线合成验证，但默认包未切换，guest 私有网络与付费模型现场尚未验收。
- 模块 04 的旧外部角色桥已从源码、依赖、示例配置及数据库 schema 移除；启动时幂等删除其专用会话表。标杆团队包仍为 `reference-only`，其角色声明已改为现存执行器。
- Bifrost 与出口逐次记账件仍是独立部署候选，付费流量尚未切入。Pi 默认包切换、手写 Messages 执行器退场及 Codex Harness 接入属于后续 PR。顺序和原因见[运行时精简决策](runtime-simplification-2026-12-05.md)。

## 验证与现场边界

本分支的离线证据以 `npm ci && npm run check && npm test && npm run check:clean-runtimes`、CI 与 CD candidate 为准。改动涉及业务和管理员服务启动校验；本 PR 未升级 guest，也未执行飞书现场验证。升级 guest 前需清理现场环境开关、宿主能力声明、旧运行目录及专用沙箱镜像；活库历史项目和账单由单独运维决策处理。
