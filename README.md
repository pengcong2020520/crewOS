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

仓库处于 **0.1.0 工程启动阶段**。已交付离线 M1 harness：SQLite WAL 数据底座、完整标杆团队包资产、团队声明解析与约束、话题唯一键、角色目录准备与路径守卫、步骤书签、人工关口、预算熔断、三车道信号量、斜杠控制及自动化回归。另有本体围栏、环境 doctor、安全抓取和优雅启停的基础实现。`LocalHarnessExecutor` 是确定性的本地测试替身，不会调用模型或飞书。

飞书业务 Bot 已在测试群通过真人操作验证群内模型回复、负责人连续补充、角色切换、话题续聊、`/budget`、`/stop` 和 `/status`。这是开发期的角色**讨论会话**：只加载本体、声明技能和私有 Wiki 文本供模型参考，没有实际技能工具调用、工作区产物、人工关口或正式工作流推进。管理员 Bot、OpenClaw / ACP、pi-durable、多模态、云文档、沙箱、Web 指挥台和 CrewForge 尚未接入。各模块的规格、实施顺序与 harness 验收见[施工总计划](docs/implementation/roadmap.md)及[模块目录](docs/modules/README.md)。任何未通过真实外部环境验收的能力都不标为完成。

## 本地运行

需要 Node.js 24 及 npm。

```bash
npm ci
npm test
npm run demo
```

`npm run demo` 创建一个离线话题项目，执行范围确认节点，经过负责人批准关口后完成归档；项目状态、事件和产物保存在被 Git 忽略的 `data/`、`workspace/`。规范中的 `fullstack-product-crew` 原样落在 `crews/`，与供离线验证的 `harness-crew` 分开。

飞书测试应用可在本地复制 `.env.local.example` 为 `.env.local`，填入应用 ID、密钥、单个测试群 ID 和模型配置，再运行 `npm run feishu:dev`。应用须订阅 `im.message.receive_v1`、加入该群，并有消息收发及用户 `union_id` 所需权限。群主输入框中 @Bot 发起需求，十分钟内同一负责人 @Bot 的补充接续当前项目；`/new 需求` 明确新建立项。已绑定项目的话题补充可直接发送，无需重复 @Bot。`/role` 切换讨论角色，`/budget` 等斜杠命令直接答复且不调用模型。密钥文件由 Git 忽略，切勿提交。
逐步验证方式和预期证据见[飞书测试应用联调手册](docs/implementation/feishu-test-runbook.md)。
2026-11-29 的真实联调结果与未覆盖项见[飞书业务 Bot 验收记录](docs/implementation/feishu-live-acceptance-2026-11-29.md)。
同日模型对话及交互体验的续测见[角色会话真实联调记录](docs/implementation/feishu-role-chat-live-2026-11-29.md)。

`npm run doctor -- crews/fullstack-product-crew [host-environment.json]` 可离线检查五角色本体资产与目标环境的抽象能力，也可将第一个参数换成 `.crew.zip` 对压缩包做大小、路径、文件哈希与反空壳检查。未提供真实宿主能力文件时会报告“尚未核验”；草稿包仍会被标为不可安装。

`npm run pack:draft -- crews/fullstack-product-crew ./fullstack-product-crew.crew.zip` 可导出带文件哈希清单的白名单**草稿包**。它确定性地排除 `.env`、会话数据库和草稿，锁文件标记 `evalPassed: false`；正式安装与发版门禁仍待 M4 完成。

## 项目结构

| 路径 | 职责 |
| --- | --- |
| `docs/source/` | 用户提供的四册原始规范与九张配图，保持原文 |
| `docs/implementation/` | 施工顺序、架构差异与验收记录 |
| `docs/modules/` | 20 个模块的独立 spec / plan / harness |
| `crews/fullstack-product-crew/` | 从原始规范提取的五角色标杆团队包 |
| `packages/protocol/` | 团队协议、工作流静态约束与版本哈希 |
| `packages/core-guard/` | 工作区路径守卫 |
| `apps/server/` | SQLite、工作流和本地 CLI harness |
| `test/` | 模块与跨模块回归 |

## 开发纪律

每个模块按 `spec → plan → tasks → 实现 → harness 报告 → 全量回归` 推进。`docs/source/` 是产品与架构需求来源，不直接将其中的代码片段视为已经验证的 SDK 接口。平台内核与团队本体的更改分别管理；任何生产发布都需要对应外部系统的真实验收证据。

参考仓库的历史与方法映射见[OryxOS 调研](docs/implementation/oryxos-study.md)，当前工程与依赖核查见[项目分析](docs/implementation/source-analysis.md)。

模块实施以仓库根目录的[工程协作约定](AGENTS.md)为准；GitHub 上的[20 模块施工总账](https://github.com/pengcong2020520/crewOS/issues/1)用于跟踪进度。
