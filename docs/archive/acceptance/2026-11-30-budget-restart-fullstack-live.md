# PR21 · 预算重启后五角色交付实测

日期：2026-11-30。环境：飞书测试群、PR21 候选进程和 PR18 留下的隔离数据库 `data/crewos-pr18-live.sqlite`。项目 `527ced88-918c-4471-948d-5f7fac46838a` 使用 `mvp-fullstack-crew`，需求和应用数据为合成测试内容。

## 现场链路

1. 项目原先在 `implement_app` 因单步 $0.45 上限暂停，累计已计费 $0.46483913；被暂停的那次模型尝试已计费 $0.45771，未将该节点产物发布为完成。
2. 项目负责人在飞书项目话题发送 `/budget raise step=1.00 total=2.50 restart`。隔离库的 `budget_attempt_restarted` 事件（seq 45）确认操作者与项目负责人一致、消息 ID 已记录，单步上限由 $0.45 改为 $1.00，项目总额仍为 $2.50，原累计费用及尝试费用均保留。这是新的计费尝试，不是恢复原模型会话。
3. 新的研发尝试产生 $0.320194 费用并通过当时的 12 项沙箱测试；独立审计重跑同一源码后给出一次 `BLOCK`。工作流回到 `implement_app`，第二次研发尝试产生 $0.421378 费用。新源码哈希为 `15ae8c5c1a9e83fe9366a030d8d858cba4dcd3d14279e3f01f39f10e969585b1`，研发及独立审计的沙箱各自返回 `tests 24 / pass 24 / fail 0`，最终审计产物为 `VERDICT: PASS`。
4. 文档节点完成并同步到飞书 Docx [交付文档](https://feishu.cn/docx/JaKfdLdfCoJDbqxn1mxcJrBtn8c)；隔离库记录的文档 ID 为 `JaKfdLdfCoJDbqxn1mxcJrBtn8c`。首个范围关口和最终交付关口均有卡片 `approve` 决策。最终 `project_done` 事件为 seq 134，项目状态为 `done`，累计计费 $1.24262985，仍低于 $2.50 项目上限。

## 证据与范围

上述费用、节点、沙箱输出、源码哈希、文档绑定、关口决策和最终状态由隔离 SQLite 的 `projects`、`project_events`、`feishu_doc_bindings` 与已发布审计产物只读核对；飞书命令由本次测试群现场操作确认。此次验证覆盖预算暂停后的负责人显式重启、返工、独立沙箱审计、文档投递、卡片批准和五角色工作流完成。

这是测试租户与合成项目的候选版验收，不代表生产部署、真实业务数据、服务商账单对账或其他团队包已验收。预算规则及离线回归见[预算模块](../../modules/09-budget-telemetry.md)，飞书路由见[通道模块](../../modules/10-feishu-channel.md)。
