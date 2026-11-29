# 15-feishu-doc-sync · 唯一文档乐观锁同步

状态：[初次同步](../archive/acceptance/2026-11-29-feishu-doc-initial-sync.md)已在飞书测试租户验收；章节原位修订已离线测试，尚未做真实飞书回归。画板和批注 API 仍待真实验收。

## Spec

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)。原始规范只作为需求，不把其中的示意 API 代码当成已验证的调用契约。
- **唯一绑定**：`(project_id, artifact_id)` 固定一个 `feishu_doc_id`。首次同步后不可因改稿创建第二份文档。最终关口只有文档写入与读回都成功才能通过。
- **章节锚点**：按 Markdown 标题划分章节；围栏代码块中的 `#` 不算标题。标题文本加同名标题序号生成稳定 `anchorKey`。`section_map_json` v2 保存每节的 `sha256`、所有一级块 ID、整篇内容 hash 和共享状态。相同 `anchorKey` 且 hash 未变的章节不调用写入 API，原一级块及其子孙块和批注保持原位。
- **局部替换**：新章节先插到旧章节首块索引，再删除旧块；删除前必须重新读取一级块列表并确认旧块连续、与本地映射一致。修改第二节时第一、三节一级块 ID 不得变化。支持新增、删除章节；已有章节重排先拒绝，避免块与评论锚点错位。
- **并发与恢复**：每次外部写入前将 pending 操作、稳定 `client_token`、预期 revision、旧块 ID 持久化。每次写入均携带 `document_revision_id`；远端 revision 与预期不符则停止，不覆盖人工编辑。创建返回后读回块和章节标记确认；进程在调用后、落库前崩溃时，只能在远端 revision 恰为预期的下一版且标记/旧块状态完全吻合时恢复，否则 fail closed。一个章节完成后立即持久化新映射，整篇 hash 仅在全部章节完成后更新。
- **旧版绑定**：旧记录若尚未写入正文，可升级为 v2 后继续初次同步；旧记录若只有整篇 `CrewOS-Sync` 标记、无章节块 ID，则无法证明哪些块带人工批注。对这类已写入记录，可重复同步相同 hash；不同内容的首次改稿必须明确进入迁移关口，不能猜测块范围并静默删改，迁移需要可信旧章节映射或人工决策。
- **图表**：官方[文档块概述](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/docs)列出创建嵌套块和删除子块接口，并明确 Diagram 块不支持作为新子块插入。[飞书更新日志](https://open.feishu.cn/changelog)说明可创建空白 Board 块，但空白 Board 不等于 Mermaid DSL 已渲染。[Markdown 转块接口](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/document-docx/docx-v1/document/convert)说明了可行的图片路径：先创建 Image 块，再用[上传素材接口](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/media/upload_all)指定其 `parent_node`，最后以[更新块接口](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/document-docx/docx-v1/document-block/patch)的 `replace_image` 绑定图片 token。这是多次远端写入，仍需渲染器、权限和可恢复的逐图状态；在该链条完成前保留 Markdown Mermaid 代码块作为可读降级，不标记为可视验收。
- **API 版本**：固定 `@larksuiteoapi/node-sdk@1.77.0`。使用 SDK 的 `document.convert`、`documentBlockDescendant.create`、`documentBlockChildren.get`、`documentBlockChildren.batchDelete`；读块与编辑调用分别按官方接口的 5 次/秒、3 次/秒上限预留节流间隔，限频错误仍会保留 pending 供重试。接口要求及频控参考[飞书 Docx API 总览](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/docs)和该版本 SDK 类型定义。

## Plan / Tasks

1. 建立 v2 章节映射、标题解析、块树校验和带页码的一级块读取。
2. 实现首次写入、章节插入/删除及 pending 恢复；用 revision 锁住每次写入，保留唯一文档绑定。
3. 用可复现 Fake Docx 覆盖“只改第二节”、同内容重试、写后崩溃、远端人工编辑、块索引漂移与旧版绑定。
4. 执行 `npm test`；按[测试租户预检](../implementation/feishu-doc-preflight.md)再验收块 ID、批注及文档外观。单独完成 Mermaid 安全渲染、Image 块上传/绑定与多次写入恢复后再做可视图验收。

## Harness 验收

- 新文档第一次同步只创建一份；相同内容重试不插入、删除或重建。
- 修改第二节后第一、三节 `sha256` 与一级块 ID 均不变，第二节旧块被替换且不会重复追加。
- 模拟插入成功后进程崩溃，再调用同步可从远端标记恢复；模拟删除成功后崩溃亦可恢复，不重复删除。
- 远端人工编辑导致 revision 漂移时，任何插入/删除前都停在冲突错误；旧块不连续或出现陌生块也停止。
- 旧版无映射绑定的不同内容明确拒绝自动覆盖，避免损失可能存在的批注。
- Mermaid 代码块仍可在文档中阅读；只有在真实租户里验证了原生画板创建、渲染与重试才可宣称“画板完成”。

**完成判定**：离线测试和真实飞书回归分别留证；本页状态及[模块索引](README.md)按实际结果更新。
