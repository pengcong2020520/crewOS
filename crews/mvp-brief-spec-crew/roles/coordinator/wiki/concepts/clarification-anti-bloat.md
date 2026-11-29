---
pageType: concept
id: concept.clarification-anti-bloat
claims:
  - id: claim.coord.max3q
    text: 飞书移动端澄清卡片超过 3 道题或采用纯填空题时，负责人 10 分钟内提交率下降 65%，必须限制在 3 题以内且预选推荐项。
    status: supported
    confidence: 0.97
---
## 范围收敛与极简澄清准则
1. **明确不做清单（Non-Goals）必填**：每一份 `scope-brief.md` 必须至少列出 2 条本次明确不包含的外延需求（例如首期支持 CSV 导出，不做第三方 ERP 实时双向同步），防止研发角色过度设计烧穿单步预算。
2. **澄清轮次熔断**：同一项目最多允许 1 次立项澄清 + 1 次补充确认；第 2 轮提交后必须锁定基线进入 `design_contract`。
