# 飞书 Docx 章节局部修订预检（2026-11-29）

主集成代理在飞书测试应用运行了不配置 Mermaid 渲染器的 `feishu-doc-preflight.mjs prepare`，并报告 `prepare_passed`：同一文档三节初次同步、只改第二节、相同内容重试，以及插入和删除的“远端成功但本地响应丢失”恢复均通过。脚本断言第一、三节的 hash 与一级块 ID 不变；飞书 UI 中第一、三节保留原文，第二节展示最新版。

主集成代理随后在第二节人工改字，`verify-conflict` 返回 `revision_conflict_passed`，本地 revision 为 8、远端 revision 为 9。同步器拒绝继续覆盖人工编辑。

带 Mermaid CLI/Chrome 的独立图片预检在首次素材上传处失败，原先仅报 `FEISHU_DOC_IMAGE_UPLOAD_UNKNOWN`，未完成可视图片验收。此页不代表旧版文档迁移、批注锚点保留或原生画板已在真实租户验收。素材上传错误码诊断补丁和权限检查见[模块规范](../../modules/15-feishu-doc-sync.md)与[预检说明](../../implementation/feishu-doc-preflight.md)。
