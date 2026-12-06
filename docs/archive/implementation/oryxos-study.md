# OryxOS 从 0 到 1 的工程节奏与 CrewOS 映射

调研时间：2026-11-29。参考仓库为 [oryx-labs/oryxos](https://github.com/oryx-labs/oryxos)，以公开 Git 历史和当前主分支为证据；借鉴工程组织方式，不复制其 Java 代码或企业 Agent OS 产品边界。

## 可验证的历史路径

1. [最初提交 `ff60bdfd`](https://github.com/oryx-labs/oryxos/commit/ff60bdfddf0fecf11afc0cef2a3c1c9d9f51a056)（2026-06-06）只有 README、许可证和忽略规则。
2. [早期脚手架提交 `8c851e2c`](https://github.com/oryx-labs/oryxos/commit/8c851e2c)（2026-06-28）已先放需求分析、技术方案、开发指南和按能力拆分的模块骨架，接口实现很薄。
3. [工程基线提交 `d40944f4`](https://github.com/oryx-labs/oryxos/commit/d40944f4)（2026-06-30）补 CI、格式、日志和模块基础契约。
4. [规格体系提交 `fb0f02d5`](https://github.com/oryx-labs/oryxos/commit/fb0f02d5)（2026-07-02）引入 constitution、spec/plan/tasks 模板与首个 Provider/ReAct 特性规格。
5. 后续特性目录同时保留 `spec.md`、`plan.md`、`tasks.md`、数据模型和 `acceptance-report.md`，例如[记忆模块规格](https://github.com/oryx-labs/oryxos/tree/main/specs/006-memory-pluggable)。当前仓库通过 [CI](https://github.com/oryx-labs/oryxos/blob/main/.github/workflows/ci.yml)持续执行构建与测试。

## 适用于 CrewOS 的方法

| OryxOS 的做法 | CrewOS 的对应实践 |
| --- | --- |
| 先锁产品目标、技术方案、模块边界 | 四册原始规范只读沉淀；另建施工计划记录差异和实际状态 |
| 按能力拆模块骨架，依赖方向先清楚 | `packages/protocol`、`packages/core-guard`、`apps/server` 起步，后续按 20 模块表扩展 |
| 每个特性有 spec、plan、tasks、验收报告 | 每个 CrewOS 模块一份独立 spec/plan/harness，完工后填实测证据 |
| 先做可独立验收的 Provider/ReAct 最小闭环 | 先做本地话题项目与关口闭环，再接飞书 / OpenClaw / pi-durable 的真实路径 |
| 每模块扩展后跑全量测试 | `npm test` 作为基础回归；外部飞书、模型、容器另有环境验收 |

## 不能直接照搬的地方

OryxOS 是 Java / Spring 多模块、通用企业 Agent Runtime；CrewOS 文档明确选择 Node.js 24、飞书双入口、OpenClaw 与 ACP、SQLite 话题编排、角色本体包。它的模块命名、数据库与 SDK 接口不构成 CrewOS 技术规范。历史也说明公开提交顺序并非严格的「全部规格完成后才写第一行代码」，因此 CrewOS 采用可运行切片与规格同步推进，每个切片保持可验收。
