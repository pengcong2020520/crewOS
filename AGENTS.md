# CrewOS 工程协作约定

## 先读

1. [README.md](README.md)：产品目标和当前真实状态。
2. [原始规范总览](docs/source/00-总览导航与阅读索引.md)：用户提供的完整需求原文与插图。
3. [施工总计划](docs/implementation/roadmap.md)和[模块索引](docs/modules/README.md)：模块边界、顺序和 harness。
4. [项目分析](docs/implementation/source-analysis.md)：已经核实的 SDK 差异与风险。
5. [当前交接](docs/implementation/current-handoff.md)：合并、常驻服务和待接续 PR 的最近核实状态。

## 修改规则

- 项目输出文档先按具体类型和读者任务查 Skill／参考，缺匹配材料时在线核对权威模板并记录来源，再确定本篇脉络；[交付规范](docs/reference/project-document-standard.md)只统一事实、表达与呈现质量。运行时只用实际提供的工具与材料，不虚称联网检索。结构、内容与真实飞书外观分别验收，示例不冒充已实现业务。
- `docs/source/` 保存原始附件，不在这里改写需求；解释、差异和新决策放在 `docs/implementation/`。
- 开发平台内核可以修改 `packages/`、`apps/`。运行时的 CrewForge 和管理员热调必须只写 `crews/<packId>/`，并经过本体围栏、评测和审计。
- 每个模块先更新其 `docs/modules/<module>.md`，再实现并留下 harness 证据；任何改动后执行 `npm test`。
- `LocalHarnessExecutor` 是离线测试替身。不得以它的通过结果宣称飞书、OpenClaw、ACP、Docker 或文档同步已在真实环境验收。
- 外部 API 版本精确锁定并在对应测试环境验收；不要将原始规范中的 `any` 示例代码当作可直接运行的契约。
- 不提交 `.env`、凭证、会话库、工作区草稿或本地导出的 `.crew.zip`。
