# CrewOS

CrewOS 是面向飞书 / Lark 业务协作的数字战队平台。它以常驻群中的独立话题承载项目，用确定性工作流调度角色本体，在人工关口、预算和安全边界内交付可追溯的产物。完整产品目标与技术蓝图见[原始规范总览](docs/source/00-总览导航与阅读索引.md)。

## 当前进度

仓库处于 **0.1.0 工程启动阶段**。已交付离线 M1 harness：SQLite WAL 数据底座、完整标杆团队包资产、团队声明解析与约束、话题唯一键、角色目录准备与路径守卫、步骤书签、人工关口、预算熔断、三车道信号量、斜杠控制及自动化回归。`LocalHarnessExecutor` 是确定性的本地测试替身，不会调用模型或飞书。

飞书双 Bot、OpenClaw / ACP、pi-durable、模型网关、多模态、云文档、沙箱、Web 指挥台和 CrewForge 尚未接入。各模块的规格、实施顺序与 harness 验收见[施工总计划](docs/implementation/roadmap.md)及[模块目录](docs/modules/README.md)。任何未通过真实外部环境验收的能力都不标为完成。

## 本地运行

需要 Node.js 24 及 npm。

```bash
npm ci
npm test
npm run demo
```

`npm run demo` 创建一个离线话题项目，执行范围确认节点，经过负责人批准关口后完成归档；项目状态、事件和产物保存在被 Git 忽略的 `data/`、`workspace/`。规范中的 `fullstack-product-crew` 原样落在 `crews/`，与供离线验证的 `harness-crew` 分开。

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

参考仓库的历史与方法映射见[OryxOS 调研](docs/implementation/oryxos-study.md)。
