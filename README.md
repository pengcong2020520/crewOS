# CrewOS

CrewOS 是面向飞书 / Lark 业务协作的数字战队平台。它以常驻群中的独立话题承载项目，用确定性工作流调度角色本体，在人工关口、预算和安全边界内交付可追溯的产物。产品目标与工程边界来自[用户提供的四册原始规范](docs/source/00-总览导航与阅读索引.md)。

## 产品蓝图

- **双入口**：业务主 Bot 处理群内项目与话题协作；管理员管家 Bot 承载造队、热调和故障通知。
- **确定性编排**：三车道并发、持久步骤书签、人工关口、双维预算和事件追踪控制执行权。
- **角色本体**：团队包声明角色、技能、知识库、工作流与环境能力；静态母包、角色家园和项目私有草稿分层隔离。
- **可信交付**：唯一飞书文档、块级乐观锁、结构化画板、批注局部修订和独立审计共同形成产物链。
- **开放复现**：CrewForge 与 `crewpack` 的 init / pack / doctor / eval / install 流程用于创建和验证新团队。

![CrewOS 五层施工蓝图](docs/source/assets/06-technical-construction-blueprint.png)

## 当前进度

仓库的 **0.2.0-mvp.1 五角色 MVP 已通过真实飞书联调**。已交付 SQLite WAL 数据底座、团队包约束、话题唯一键、角色目录与路径守卫、步骤书签、两道人工关口、预算熔断、三车道信号量、斜杠控制及自动回归。`LocalHarnessExecutor` 仍只是确定性的离线测试替身。

`mvp-fullstack-crew` 把飞书需求接入协调官、架构师、研发、独立审计官和文档官。研发的 Node.js 源码与测试在无网 Docker 沙箱运行；审计官独立复跑并可 BLOCK 返回研发；交付文档由应用写入并读回同一份飞书 Docx；最终发布仍需负责人批准。本地 macOS LaunchAgent 提供常驻、异常重启和单应用长连接切换。真实验收范围和结果记录在[五角色 MVP 联调记录](docs/implementation/full-mvp-live-acceptance-2026-11-29.md)。Docx 章节局部修订已在测试租户预检，图片上传与批注仍待验收；直接 Messages 工具适配器不代表 OpenClaw / ACP，管理员 Bot、pi-durable、多模态、Web 指挥台和 CrewForge 属于后续里程碑。各模块的规格、实施顺序与 harness 见[施工总计划](docs/implementation/roadmap.md)及[模块目录](docs/modules/README.md)。

## 本地运行

需要 Node.js 24 及 npm。

```bash
npm ci
npm test
npm run demo
```

`npm run demo` 创建一个离线话题项目，执行范围确认节点，经过负责人批准关口后完成归档；项目状态、事件和产物保存在被 Git 忽略的 `data/`、`workspace/`。规范中的 `fullstack-product-crew` 原样落在 `crews/`，与供离线验证的 `harness-crew` 分开。

飞书测试应用可在本地复制 `.env.local.example` 为 `.env.local`，填入应用 ID、密钥、测试群 ID 和支持工具调用的模型配置，再运行 `npm run feishu:dev`。默认使用 `mvp-fullstack-crew`；应用须订阅 `im.message.receive_v1`、加入该群，并有消息收发、`union_id`、`docx:document` 和 `docs:permission.member:create` 权限。在群主输入框结构化 @Bot，或发送 `/new 需求`，可创建独立话题项目；后续普通补充请在该项目话题内发送。`/approve`、`/reject`、`/retry`、`/budget`、`/status`、`/stop` 可在对应话题发送；在群主输入框操作具体项目时请带项目 ID。两道关口分别批准范围与最终交付。[配置参考](docs/reference/configuration.md)列出当前环境变量；密钥文件由 Git 忽略。

macOS 常驻部署使用 `npm run service:install`；用 `npm run service:status` 检查状态，用 `npm run service:stop` 暂停。安装前须具备 Node.js 24、Docker 和权限为 `600` 的 `.env.local`，并确保同一飞书应用没有另一个长连接消费者。服务脚本只把密钥文件路径放入 LaunchAgent 配置，不将密钥写入 plist。
逐步验证方式和预期证据见[飞书测试应用联调手册](docs/implementation/feishu-test-runbook.md)。
2026-11-29 的真实联调结果与未覆盖项见[飞书业务 Bot 验收记录](docs/implementation/feishu-live-acceptance-2026-11-29.md)。
同日模型对话及交互体验的续测见[角色会话真实联调记录](docs/implementation/feishu-role-chat-live-2026-11-29.md)。
主链路断点与优先级见[TPR 审查](docs/implementation/mvp-critical-path-audit.md)，工具工作流实测见[最小切片真实联调](docs/implementation/mvp-tool-workflow-live-2026-11-29.md)。

`npm run doctor -- crews/fullstack-product-crew [host-environment.json]` 可离线检查五角色本体资产与目标环境的抽象能力，也可将第一个参数换成 `.crew.zip` 对压缩包做大小、路径、文件哈希与反空壳检查。未提供真实宿主能力文件时会报告“尚未核验”；草稿包仍会被标为不可安装。

`npm run pack:draft -- crews/fullstack-product-crew ./fullstack-product-crew.crew.zip` 可导出带文件哈希清单的白名单**草稿包**。它确定性地排除 `.env`、会话数据库和草稿，锁文件标记 `evalPassed: false`；正式安装与发版门禁仍待 M4 完成。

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

## 开发纪律

每个模块按 `spec → plan → tasks → 实现 → harness 报告 → 全量回归` 推进。`docs/source/` 是产品与架构需求来源，不直接将其中的代码片段视为已经验证的 SDK 接口。平台内核与团队本体的更改分别管理；任何生产发布都需要对应外部系统的真实验收证据。

参考仓库的历史与方法映射见[OryxOS 调研](docs/implementation/oryxos-study.md)，当前工程与依赖核查见[项目分析](docs/implementation/source-analysis.md)。

模块实施以仓库根目录的[工程协作约定](AGENTS.md)为准；GitHub 上的[20 模块施工总账](https://github.com/pengcong2020520/crewOS/issues/1)用于跟踪进度。
