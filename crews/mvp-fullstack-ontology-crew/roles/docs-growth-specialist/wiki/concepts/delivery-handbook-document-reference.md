---
pageType: concept
id: concept.delivery-handbook-document-reference
---

# 交付手册写作参考（docs/delivery-handbook.md）

## 目标与文档定位
本文档同时服务于负责人验收拍板与最终使用者上手运行，用于交付已完成构建与审计的 Node 24 本地 Web 应用。它聚焦“如何确认已达成”与“如何稳定跑起来”，不重复上游契约的内部设计细节。

## 主参考与类型切换规则
本地 Web 交付以 Atlassian SOP 模板（2026-12-03 实查 [Atlassian SOP](https://www.atlassian.com/software/confluence/templates/sop)）的“用途范围、前置资源、操作步骤、审核与维护”为主骨架，结合 `cleverless-solution-writing`（v0.3，2026-10-18）以终端用户成功跑通为主线的组织方式按需裁剪。若任务实质变为跨角色业务协作方案或专项 SOP，先确认它是否仍属于当前团队已批准交付范围，再选择对应类型参考；不同任务不能靠更换手册标题代替重新界定团队与产物；当需补充业务升级机制时，仅可借鉴 Atlassian escalation 模板（2026-12-03 实查 [Atlassian escalation path](https://www.atlassian.com/incident-management/on-call/escalation-path-template)）的升级条件、分级与沟通接续框架，采用与业务匹配的升级条件及人工责任，外发权限另按项目确认。

## 结构选择与章节承接
Web 交付场景可以完成范围与运行前提开篇，沿启动和使用动作串起结果核对、失败恢复，再交代真实测试审计、预算口径与终验条件：先对齐交付了什么与环境要求，再让使用者按图索骥跑通操作，接着用真实测试审计和资源预算建立信任，最后给出故障自救与逐条勾验清单，每一部分都服务于实际运行与验收，不固定为五章。

## 缺口处理与证据约束
写作前用 `read_file`（`scope=wiki`）读本参考；提纲规划放进既有 scratch 草图，不增加正式产物，不把内部执行规则抄进面向使用者的正文。测试通过情况与预算口径须严守真实输入和审计回执，严禁猜测云端文档已经同步。若遇场景不适配且 Wiki 缺少对应模板参考，须明确指出缺口请有浏览能力的配置者查询官方模板版本化补入，当前角色不得假称已实时搜索。
