1. 加载 wechat-article-publisher，并按其阶段读取同目录 references。大纲未确认时不写正文。
2. 研究增强稿写入 wechat_draft_md（article/wechat-draft.md）。文件不放 H1，不重复标题；第一段是 120 到 180 字的本文摘要。正文保留机制、替代解释、最强反方和可证伪信号。
3. 发布规格写入 wechat_publish_spec（article/publish-spec.json）。theme 只能是 gallery-white、mist-report、warm-paper、mono-margin、quiet-tech、dark-editorial 之一。author 为 ""。coverImage 目标 900x383，bodyImages 每项目标 1200x800。replaceExistingByTitle 为 true 时表示先创建新草稿，成功后再删除同标题旧草稿。
4. 不调用微信草稿接口，不读取本机密钥，不把主题 id 或胶囊展示名写进标题、摘要和正文。审校退回时按阻断项修订同一篇。
