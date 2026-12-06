# CrewOS

CrewOS 是面向飞书 / Lark 业务协作的多角色数字战队平台。群内先做轻量讨论，确认立项后以独立话题承载项目；确定性工作流在人工关口、预算护栏与沙箱边界内调度角色，交付可追溯产物。产品目标与工程边界见[四册原始规范](docs/source/00-总览导航与阅读索引.md)。

![CrewOS 实际交付并自动启动的合成便签应用](docs/assets/crewos-preview.jpg)

飞书立项、独立审计与终审后自动启动的真实预览；图中为合成应用的完成状态筛选。

## 核心能力与产品效果

- **主群讨论与话题隔离**：主群 `@Bot` 短文本沟通不误触发立项；仅 `/new` 明确开工，并在独立话题内承接范围确认、终审与原位摘要卡费用更新，避免跨项目上下文混淆。
- **确定性编排与预算护栏**：通过三车道并发、持久步骤书签、两道人工关口与双维预算熔断控制执行权，支持长链路的审计、急停与按步骤恢复。
- **沙箱研发与独立审计**：研发源码与测试在无网 Docker 沙箱运行，平台先做独立复跑验证再交由审计官核查，通过后原位修订同一份飞书 Docx 并由负责人终审。
- **工坊造队与隔离运行**：Web 管理员工坊支持克隆、编辑、评测、发布和独立群启用，`crewpack` CLI 提供 init / doctor / eval / pack / install；常驻服务与预览采用双 Linux OS UID 与 rootless Docker 隔离。

## 本地运行

需要 Git、Node.js 24 及 npm。在终端运行以下离线演练：

```bash
git clone https://github.com/pengcong2020520/crewOS.git
cd crewOS
npm ci
npm test
npm run demo
```

命令会运行确定性离线替身 `LocalHarnessExecutor`，在终端打印项目 `projectId`、状态变迁与事件（数据写入 Git 忽略的 `data/` 与 `workspace/`，不连接外部飞书或模型）。

## 文档导航

- **飞书接入与常驻运维**：按[飞书联调手册](docs/implementation/feishu-test-runbook.md)配置测试应用并立项；参数与常驻环境见[配置参考](docs/reference/configuration.md)、[Linux 常驻运维](docs/reference/resident-linux-runtime.md)及[预览运维说明](docs/reference/preview.md)。
- **使用指南**：业务群与指挥台操作见[飞书业务群与本机指挥台](docs/reference/feishu-business.md)；团队包编辑、评测与发布见[管理员工坊](docs/reference/admin-studio.md)与[CrewPack CLI 指南](docs/reference/crewpack-cli.md)。
- **架构与接手**：全站索引见[文档导航](docs/README.md)，模块设计与进度见[模块目录](docs/modules/README.md)、[施工总计划](docs/implementation/roadmap.md)及[20 模块施工总账](https://github.com/pengcong2020520/crewOS/issues/1)；运行时取舍见[精简决策](docs/implementation/runtime-simplification-2026-12-05.md)。开发接手先读[当前交接](docs/implementation/current-handoff.md)与[工程协作约定](AGENTS.md)。
- **验收证据**：造队与早期预览记录见[造队验收记录](docs/archive/acceptance/2026-11-30-f0003-crewforge-live.md)及[本轮工坊、自动预览与取件验收](docs/archive/acceptance/2026-12-03-preview-studio-live.md)。

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| `docs/source/` | 用户提供的四册原始规范与九张配图（保持原文） |
| `docs/implementation/`、`docs/modules/` | 施工顺序、交接记录与 20 个模块的 spec / plan / harness |
| `crews/` | 标杆团队包 `fullstack-product-crew` 与 MVP 团队包 |
| `packages/` | `protocol/`（协议、静态约束与版本哈希）与 `core-guard/`（路径守卫） |
| `apps/server/`、`test/` | SQLite WAL、工作流服务、本地 CLI harness 与模块/集成测试 |
