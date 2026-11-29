---
pageType: concept
id: concept.feishu-doc-layout-rules
claims:
  - id: claim.doc.h2_anchor
    text: 保持二级标题编号与语义稳定，可使 feishu-docx-engine 在修订时精准命中原章节，保留 100% 未改章节上的同事划词评论。
    status: supported
    confidence: 0.98
---
## 飞书唯一云文档精排三原则
1. **章节锚点稳定**：局部修订时不随意重命名未波及章节的 `## ` 二级标题。
2. **画板节点精简**：单个 Mermaid 图节点数控制在 12 个以内，超过时按分层拆成两张图，确保文档内嵌预览字迹清晰。
