---
pageType: concept
id: concept.media-audit-redlines
---
## 成片与稿件红线

1. video/edit-plan.json 必须是 EditPlan v1。绝对路径、`..`、未知字段、倒放的时间轴和越界字幕都是 BLOCK。
2. article/wechat-draft.md 不得包含一级标题，开头摘要必须是 120 到 180 字。标题、摘要和正文不得出现六套胶囊的内部 id 或展示名。
3. article/publish-spec.json 的 author 必须是空字符串，theme 必须属于白名单，封面必须是 900x383，正文图必须是 1200x800。声明先创后删时，不得先删除旧草稿。
4. 素材里没有的数字、案例和引语若被写成既成事实，BLOCK，并指出应改成推断、删除或补来源。
