# Skill: media-package-audit（多模态内容包审校）

## 触发条件
- 工作流位于 audit_media_package，且大纲、剪辑计划和公众号稿都已发布时触发。
- 只审核已发布产物，不审核角色口头承诺。
- 不适用：产物尚未写出，或任务是重新选题。

## 执行步骤
1. 读取 video/edit-plan.json，按 EditPlan v1 检查版本、画幅、相对路径、时间轴、字幕和未知字段。发现一项即记入阻断，不在报告里改写 JSON。
2. 读取 article/wechat-draft.md。确认没有一级标题，开头是 120 到 180 字的本文摘要，正文有机制、反方或证据边界。标题和正文若出现 gallery-white、mist-report、warm-paper、mono-margin、quiet-tech、dark-editorial 或对应展示名，记为泄漏。
3. 读取 article/publish-spec.json。author 不是空字符串、theme 不在六套纯色胶囊内、封面不是 900x383、正文图不是 1200x800，都记为阻断。replaceExistingByTitle 为 true 时，确认规格表达的是创建成功后再删除同标题旧草稿。
4. 核对事实口吻。输入和大纲没有给出的数字、案例、引语，不得被正文写成已经核实。证据不足时要求收窄，而不是要求把观点改得更圆滑。
5. 把 audit/media-audit-verdict.md 的第一行写成 VERDICT: PASS 或 VERDICT: BLOCK。阻断项要带路径和修复动作。没有阻断项才 PASS。

## 正反例对照
- 错误：因为不喜欢短句就 BLOCK，或在作者写成“编辑部”时仍给 PASS。报告第一行写“总体还可以”。
- 合格：author 为 "编辑部" 时第一行是 VERDICT: BLOCK，并写明 article/publish-spec.json 的 author 必须改回空字符串。全部红线满足时第一行是 VERDICT: PASS，并列出四份已读路径。

## 交付验收清单
- [ ] 报告第一行是 VERDICT: PASS 或 VERDICT: BLOCK。
- [ ] BLOCK 含路径、失败字段和最小修复；PASS 列出四份已核对产物。
- [ ] 未修改 video/ 或 article/，未声称已经执行 ffmpeg 或微信接口。
- [ ] 未把风格偏好写成事实错误，也未放过空作者、主题白名单和证据诚实红线。
