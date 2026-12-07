---
pageType: concept
id: concept.wechat-draft-contract
---
## 公众号稿件契约

1. article/wechat-draft.md 是研究增强稿，不是内部初稿的修订痕迹展示。开头使用引用形式的本文摘要，长度为 120 到 180 字。正文不使用一级标题。
2. article/publish-spec.json 的 schemaVersion 为 1。author 固定为 ""。theme 使用六套纯色胶囊的内部 id，但这个 id 不得出现在标题、摘要或正文。
3. 封面槽位是 900x383，正文图槽位是 1200x800。replaceExistingByTitle 为 true 时，下游只允许先创建再删除同标题旧草稿。本角色不发起网络请求。
