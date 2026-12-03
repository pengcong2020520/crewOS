# CrewOS

CrewOS 是面向飞书 / Lark 业务协作的数字战队平台。群内先做简短讨论，明确立项后以独立话题承载项目；确定性工作流在人工关口、预算和安全边界内调度角色、交付可追溯产物。产品目标与工程边界来自[用户提供的四册原始规范](docs/source/00-总览导航与阅读索引.md)。

## 产品蓝图

- **双入口**：业务主 Bot 处理群内项目与话题协作；管理员管家 Bot 承载造队、热调和故障通知。
- **确定性编排**：三车道并发、持久步骤书签、人工关口、双维预算和事件追踪控制执行权。
- **角色本体**：团队包声明角色、技能、知识库、工作流与环境能力；静态母包、角色家园和项目私有草稿分层隔离。
- **可信交付**：唯一飞书文档、块级乐观锁、结构化画板、批注局部修订和独立审计共同形成产物链。
- **开放复现**：CrewForge 与 `crewpack` 的 init / pack / doctor / eval / install 流程用于创建和验证新团队。

![CrewOS 五层施工蓝图](docs/source/assets/06-technical-construction-blueprint.png)

## 当前进度

仓库的 **0.2.0-mvp.1 五角色 MVP 已通过真实飞书联调**。已交付 SQLite WAL 数据底座、团队包约束、话题唯一键、角色目录与路径守卫、步骤书签、两道人工关口、预算熔断、三车道信号量、斜杠控制及自动回归。`LocalHarnessExecutor` 仍只是确定性的离线测试替身。

`mvp-fullstack-crew` 把飞书需求接入协调官、架构师、研发、独立审计官和文档官。研发的 Node.js 源码与测试在无网 Docker 沙箱运行；平台在审计前独立复跑，审计官依据回执可 BLOCK 返回研发；交付文档原位更新同一份飞书 Docx，Mermaid 以 PNG 图片显示；最终发布仍需负责人批准。业务 Bot 的 macOS LaunchAgent 已常驻运行，本机 Web 指挥台默认只读，可查看项目事件、完整尝试账单和产物版本差异；通过飞书配对后可按权限管理项目与群设置。终审批准后，独立账户的 rootless 预览网关可自动启动隔离预览并在原话题回帖地址；该链路只在单机 Linux 客机实测过，常驻的 macOS 服务没有预览网关。飞书原话题的 PDF、Word、Excel 和图片入站已实测；无视觉能力时，图片只登记为待视觉解析。

第二管理员应用已在隔离群完成 CrewForge 四步造队、真实模型基础评测、一次性审批和正式包发布。生成的三角色团队也在隔离业务群完成 `/new`、两道人审、三份飞书文档原位修订与最终验收；本轮只验文档设计，没有实际举办活动。业务与管理员 Bot 现以两个独立 macOS 服务常驻，管理员重启后的群内回帖已实测。自动热修、OpenClaw / ACP、跨机器包信任和指挥台生产授权仍待验收。详见[当前模块状态](docs/modules/README.md)、[造队验收记录](docs/archive/acceptance/2026-11-30-f0003-crewforge-live.md)和[预览验收记录](docs/implementation/preview-feishu-live-acceptance-2026-12-01.md)；接手开发先读[当前交接](docs/implementation/current-handoff.md)。

## 本地运行

需要 Git、Node.js 24 及 npm。在终端运行：

```bash
git clone https://github.com/pengcong2020520/crewOS.git
cd crewOS
npm ci
npm test
npm run demo
```

终端会打印离线项目的 `projectId`、状态变迁和事件。该演练使用 `LocalHarnessExecutor`；项目数据写入 Git 忽略的 `data/` 与 `workspace/`。规范中的 `fullstack-product-crew` 原样保存在 `crews/`，与离线演练使用的 `harness-crew` 分开。

接入飞书测试应用、创建首个真实项目和常驻运行，按[飞书联调手册](docs/implementation/feishu-test-runbook.md)依次操作；环境变量见[配置参考](docs/reference/configuration.md)。

群聊、项目摘要卡、群设置与 Web 身份配对的用法及验收范围，见[飞书业务群与本机指挥台](docs/reference/feishu-business.md)。

在浏览器中编辑、评测、发布并启用团队，见[管理员工坊](docs/reference/admin-studio.md)；命令行方式见[CrewPack CLI 指南](docs/reference/crewpack-cli.md)。

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `docs/source/` | 用户提供的四册原始规范与九张配图，保持原文 |
| `docs/implementation/` | 施工顺序、架构差异与验收记录 |
| `docs/modules/` | 20 个模块的独立 spec / plan / harness |
| `crews/fullstack-product-crew/` | 从原始规范提取的五角色标杆团队包 |
| `crews/mvp-brief-spec-crew/` | 两角色真实工具与人工关口切片；不代表五角色交付完成 |
| `crews/mvp-fullstack-crew/` | 五角色、两道关口、沙箱、独立审计与文档交付的 MVP 团队包 |
| `packages/protocol/` | 团队协议、工作流静态约束与版本哈希 |
| `packages/core-guard/` | 工作区路径守卫 |
| `apps/server/` | SQLite、工作流和本地 CLI harness |
| `test/` | 模块与跨模块回归 |

## 继续阅读

- [文档导航](docs/README.md)：按首次使用、CLI、配置、模块架构和历史证据寻找资料。
- [施工总计划](docs/implementation/roadmap.md)：模块顺序与待办；[模块目录](docs/modules/README.md)给出各模块 spec 和 harness。
- [工程协作约定](AGENTS.md)：贡献代码和文档时遵循的规则；[20 模块施工总账](https://github.com/pengcong2020520/crewOS/issues/1)跟踪进度。
