# 飞书 Docx 明文标记清理 · 测试租户实测

日期：2026-11-30。主集成代理使用 PR20 候选版 `FeishuDocSink.sync`，对 PR18 测试留下的独立数据库绑定及同一份飞书文档执行原位同步。此前[投递实测](2026-11-30-feishu-doc-delivery-outbox-live.md)已记录该文档正文可见 `CrewOS-Section` 标记。

## 实际观察

- `feishu_doc_id` 始终为 `OdmodW8E0o69eYxU1rycbvTUnYd`，没有创建第二份文档。远端 revision 从 51 到 59；本地 `last_synced_ver` 保持 4，章节数保持 8，`section_map_json.markerless` 变为 `true`。
- 主集成代理在已登录的飞书界面重新加载同一文档 URL，目视确认正文不再显示 `CrewOS-Section` 或 `CrewOS-Sync`，并仍可读到“周六上午”“重复报名拦截”“报名编号可查询状态”。

## 验证边界

本次真实租户操作验证了已有八章节文档的同文档清理与可读内容保留。没有在真实租户注入删除响应丢失、人工同时改稿，也没有核对现存批注锚点或每个非标记块 ID；这些行为由 Fake Docx 回归测试覆盖，不能据此宣称真实环境已验收。新文档直接使用无标记协议的真实外观、原生画板和生产隔离渲染环境另验。
