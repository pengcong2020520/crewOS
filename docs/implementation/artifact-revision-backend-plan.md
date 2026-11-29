# W-06 后端切片 · 正式产物版本与受限读取

## 范围

工作流完成本地校验后，为声明的正式产物写私有 SHA256 快照；`artifact_revisions`、步骤书签、Docx 投递 outbox 和发布提交键同一 SQLite 事务提交。相同内容重放不增加版本。远端文档同步仍由提交后的 outbox 执行。`GET /api/projects/:id/artifacts/:artifactId/revisions/:version` 仅向准入群的锁定团队包声明产物返回经路径和哈希验证的快照。

本切片保留现有指挥台界面；版本选择与逐行 Diff 的浏览器交互留在 PR #17。旧项目此前被覆盖的内容不回填。

## Harness

- 本地发布、打回改稿、同哈希重放、投递失败、事务故障及重启恢复；检查版本行、私有快照、步骤书签、outbox 与远端调用边界。
- API 检查缺失版本、伪造产物、声明路径不符、损坏/符号链接快照和非准入群，失败时不返回未验证内容。
- 真实飞书原话题两轮打回：同一 Docx 先后显示 20 人和 18 人版本；私有 v1/v2 快照 SHA256 与 API 返回一致。证据见[验收记录](../archive/acceptance/2026-11-30-artifact-revision-backend-live.md)。
- 完整 `npm test` 与 PR 的 CI/CD 通过后才合并；浏览器 Diff 的视觉结果不计入本切片验收。
