# 15-feishu-doc-sync · 唯一文档乐观锁同步

状态：[初次同步](../archive/acceptance/2026-11-29-feishu-doc-initial-sync.md)、[新文档章节局部修订](../archive/acceptance/2026-11-29-feishu-doc-section-preflight.md)、[Mermaid PNG 图片显示及冲突](../archive/acceptance/2026-11-30-feishu-doc-mermaid-image.md)、[PR22 候选版真实 Docx 图片预检](../archive/acceptance/2026-11-30-resident-mermaid-candidate-feishu.md)、[常驻服务 PNG 完整工作流](../archive/acceptance/2026-11-30-resident-mermaid-live-workflow.md)，以及[旧文档原位清理和新文档无标记外观](../archive/acceptance/2026-11-30-feishu-doc-markerless-live.md)已在飞书测试租户分别验收。清理丢响应恢复、原生画板、批注锚点和生产隔离渲染环境仍待真实验收。

[2026-12-03 文档类型与常驻联调](../archive/acceptance/2026-12-03-resident-live-upgrade.md)另已完成无标记新手册的五角色完整工作流及同 ID 三版修订；实际查看类型规范、修订售后示例的目录、表格、PNG 及窄浏览器窗口；旧示例 revision 冲突保持未覆盖，独立修订示例不能冒充该旧文档原位更新。

## Spec

飞书成品按[项目输出文档规范](../reference/project-document-standard.md)先确定具体类型和读者任务，再选择适用参考、规划本篇的章节承接与内容深度；范围确认书、架构契约、审计结论和操作手册分别组织，不能使用通用章节模板。共同要求只覆盖事实、表达、图表和阅读质量，并区分结构校验、内容评审和真实成品目视验收。

参考选择先查当前角色 Skill 及其可用材料。缺少匹配参考时，由具备浏览能力的配置阶段核对线上权威模板，记录来源、核对日期、适用范围及结构取舍，再固化到团队包中。当前 Messages 工具没有实时检索能力；运行时只能使用随包或任务已提供的参考，不得把网址、模板目录或推测写成已阅读的依据。仍缺参考的类型须标出资料缺口，不能用另一类文档的模板填充。

当前通道是 Markdown 转原生 Docx 块及 Mermaid PNG 图片，不承诺原生 Board、Vega-Lite、任意 CSS 或全部批注保留。局部修订保留无关 H1～H6 标题文字和章节顺序；需要实质改造文档结构时明确修改范围，不为了统一版式整体重排已有文档。新规则不触发历史文档批量改写。

新建云文档标题采用可读项目名与首个正文 H1，缺少 H1 时使用“交付文档”；不自动拼接 artifact key 或项目 UUID。标题去控制字符、限长且不重复同名项目。已绑定文档继续原 ID、原标题及章节定位，不因质量升级自动改名。

配置 Mermaid 渲染器的新文档以图片呈现图示，转换原生正文时移除真实 Mermaid 围栏源码，图输入与正式内容哈希仍取完整原稿。绑定记录持久化该呈现模式；旧绑定及其 pending 沿原有代码／图片布局恢复，不自动迁移。未配置渲染器时保留代码降级；不得隐藏普通代码或嵌套示例中的字面围栏。当前图片放在所属章节末尾，作者把对应图题与解读就近放在该节末尾；图独占正文时仍应有可读图题。

渲染器兼容标签中常见的裸 `<br>`、`<br/>`、`<br />`（大小写不敏感）：先对原始输入执行长度限制，仅把这三种无属性标记替换为普通空格，再对实际 CLI 输入执行完整安全校验。它不开放 HTML；带属性的 br、其他标签、URL、指令和点击行为仍在启动 CLI 前拒绝。归一化只作用于临时渲染输入，不改正式原稿、章节哈希或 outbox，不要求模型重写既有产物。

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)。原始规范只作为需求，不把其中的示意 API 代码当成已验证的调用契约。
- **唯一绑定**：`(project_id, artifact_id)` 固定一个 `feishu_doc_id`。首次同步后不可因改稿创建第二份文档。最终关口只有文档写入与读回都成功才能通过。
- **多产物显示**：同一项目若声明范围、方案、审计三项同步，分别创建并分享三份可辨认的工作文档；新标题采用项目与正文名称，稳定产物 ID 留在绑定和审计中。每项返工仍更新原 URL。文档分享不表示人工关口或独立审计已通过，群内完成回执须从绑定表逐项列链接。离线 fake 和真实测试群分别验收三份绑定、标题与可访问性。
- **章节定位**：按 Markdown 标题划分章节；围栏代码块中的 `#` 不算标题。标题文本加同名标题序号生成稳定 `anchorKey`，仅存于 `section_map_json`，不写入文档正文。映射保存每节的 `sha256`、所有一级块 ID、整篇内容 hash 和共享状态。相同 `anchorKey` 且 hash 未变的章节不调用写入 API，原一级块及其子孙块和批注保持原位。
- **局部替换**：新章节先插到旧章节首块索引，再删除旧块；删除前必须重新读取一级块列表并确认旧块连续、与本地映射一致。修改第二节时第一、三节一级块 ID 不得变化。支持新增、删除章节；已有章节重排先拒绝，避免块与评论锚点错位。
- **并发与恢复**：每次外部写入前将 pending 操作、稳定 `client_token`、预期 revision、旧块 ID、转换所得一级块的类型与文本签名和章节块数持久化。Image 创建的 token 包含此次写入的基准 revision；同一 Mermaid 图在后来只改正文时会创建新的章节 Image 块，不会命中飞书上次请求的幂等结果。每次写入均携带 `document_revision_id`；远端 revision 与预期不符则停止，不覆盖人工编辑。创建返回后读回块，确认新增段落数量、类型、文本、原有块 ID 的前后顺序均与 pending 完全一致；进程在调用后、落库前崩溃时，只能在远端 revision 恰为预期的下一版且上述条件完全吻合时恢复，否则 fail closed。一个章节完成后立即持久化新映射，整篇 hash 仅在全部章节完成后更新。
- **停止边界**：工作流传入的 `AbortSignal` 贯穿章节读写、素材上传和 Mermaid 子进程。停止后不再发起下一次 SDK 调用；已发出的远端写入可能完成，保留本地 binding/pending，由下次按 revision 与块状态恢复。取消异常不得被包装为普通飞书 API 错误。
- **工作流在本地发布事务中登记文档投递**，提交后才调用适配器。后续节点等待原稿投递和哈希核验成功。远端成功、本地确认失败时，恢复须核验同一目标和修订，避免重复建文档或插块。`/stop` 保留未投递项。
- **文档冲突时，负责人先与管理员核对两版**。飞书版本变化或无法核对章节时，系统暂停同步，保留飞书上的修改和本地发布稿。处理差异后，由负责人在原话题发送 `/retry`。重试仍检查原文档的版本和块映射。它不会强制覆盖、自动合并或跳过审批。
- **维护者可从 `feishu_doc_delivery_blocked` 事件核对原因**。版本冲突立即停止自动重试。临时故障按同一投递记录累计，首次尝试后最多自动重试两次，重启不重置。需要人工处理时，排队中的项目在当前书签进入 `failed`，待投递项保留原文和失败原因。重试沿用负责人权限、费用核对与预算检查，已发布的角色步骤不重跑。
- **旧版绑定**：旧记录若尚未写入正文，可升级为 v2 后继续初次同步；旧记录若只有整篇 `CrewOS-Sync` 标记、无章节块 ID，则必须由[专用迁移命令](../implementation/feishu-doc-legacy-migration.md)提供原次同步的旧 Markdown。迁移前确认本地旧稿 hash、远端 marker、revision、转换后一级块的类型与文本逐块一致，再把旧块 ID 按标题锚点归入 `section_map_json`；任何一项不一致就停止，要求人工选择处理范围。迁移只更新本地映射，不写远端正文。无法取得旧稿时，相同内容可重试，不同内容不能自动改稿。
- **图表**：官方[文档块概述](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/docs)列出创建嵌套块和删除子块接口，并明确 Diagram 块不支持作为新子块插入。[飞书更新日志](https://open.feishu.cn/changelog)说明可创建空白 Board 块，但空白 Board 不等于 Mermaid DSL 已渲染。[Markdown 转块接口](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/document-docx/docx-v1/document/convert)说明了图片路径：配置 `CREWOS_MERMAID_CLI_PATH` 指向精确版本 `@mermaid-js/mermaid-cli@12.2.0`，限制外部 URL/指令并以 2 倍比例渲染 PNG；在相应章节末创建 Image 块，以[上传素材接口](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/media/upload_all)指定 `parent_type=docx_image`、`parent_node=Image BlockID`，再以[更新块接口](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/document-docx/docx-v1/document-block/patch)的 `replace_image` 绑定图片 token。每次文档编辑前记录 pending/revision；上传后丢响应可能产生不可见孤儿素材，但不能重复创建可见图片块。未配置渲染器时保留 Mermaid 代码块作为可读降级，不标记为可视验收。图片是栅格图，不是可编辑画板；生产隔离运行环境仍待验证。
- **常驻渲染运行时**：Mermaid CLI 使用独立的、带 lockfile 的精确版本安装，不进入主服务的 `npm ci` 依赖，也不依赖临时目录。macOS LaunchAgent 在替换旧服务前检查 `.env.local` 中显式配置的 CLI 与 Chrome 绝对路径、可执行性、CLI 版本及固定合成图的 PNG 试渲染；检查失败时保留旧服务。未配置 CLI 时继续按代码块降级。渲染子进程需能在 LaunchAgent 的精简 `PATH` 下找到当前 Node；这项配置只用于测试租户常驻服务，生产无网隔离仍单独验收。
- **旧可见标记清理**：既有 v2 绑定可能含 `CrewOS-Section` 正文块。先按旧 pending 协议恢复未完成写入，再在相同文档中逐个验证末尾标记块的完整文本、类型、ID、相邻块顺序与 revision，使用独立 pending 和稳定 token 仅删除该标记块；丢删除响应可按下一 revision 与剩余块 ID 恢复。任一块被人工编辑或位置不符即停止，不删除正文。全部清完后持久化 `markerless` 状态；新写入只使用无标记协议。此清理保留其余块 ID 与批注锚点，不创建新文档，也不用隐形字符或文字样式藏标记。
- **素材与版本诊断**：上传接口须有 [`docs:document.media:upload`](https://open.larkoffice.com/document/ukTMukTMukTM/uYTM5UjL2ETO14iNxkTN/scope-list) 或官方列出的等效权限。锁定的 SDK 把成功响应解包为 `{file_token}`；HTTP 错误会抛异常。异常对外仅报告数字 HTTP/业务码或受限传输错误码，不输出原始 AxiosError、请求头、响应正文和凭据。上传失败保留 `image_upload` pending，真实环境修正权限或参数后可恢复同一 Image 块。Image 块创建后的版本断言失败时，仅输出操作名与请求前、响应、读回的安全整数 revision；保留 `image_create` pending，不因版本差异自动重试写入或放宽冲突锁，待确认真实飞书修订行为。
- **API 版本与配置**：固定 `@larksuiteoapi/node-sdk@1.77.0`。使用 SDK 的 `document.convert`、`documentBlockDescendant.create`、`documentBlockChildren.get`、`documentBlockChildren.batchDelete`；读块与编辑调用分别按官方接口的 5 次/秒、3 次/秒上限预留节流间隔，限频错误仍会保留 pending 供重试。接口要求及频控参考[飞书 Docx API 总览](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/docs)和该版本 SDK 类型定义；环境变量见[配置参考](../reference/feishu-doc-sync-config.md)。

## Plan / Tasks

1. 建立 v2 章节映射、标题解析、块树校验和带页码的一级块读取。
2. 实现首次写入、章节插入/删除及 pending 恢复；用 revision 锁住每次写入，保留唯一文档绑定。
3. 用可复现 Fake Docx 覆盖“只改第二节”、同内容重试、写后崩溃、远端人工编辑、块索引漂移与旧版绑定。
4. 增加旧稿驱动的迁移命令与逐块对照测试；增加 Mermaid PNG 渲染器插槽、Image 创建/上传/绑定状态机和丢响应测试。
5. 以 markerless 新文档及旧 v2 文档运行恢复、人工改动和标记清理测试；执行 `npm test`；按[测试租户预检](../implementation/feishu-doc-preflight.md)再验收块 ID、批注、图片权限与文档外观。原生 Board 另行验收。
6. 将渲染器依赖锁在独立安装目录；对 LaunchAgent 配置做启动前校验，再从常驻服务产生的新文档目视检查 PNG。原有代码块文档不会因启用渲染器自动补图。
7. 修正写作指引、角色 Skill 与随包参考：按产物类型先选参考，再规划章节如何承接；补齐售后协作方案示例的业务决策、升级规则、工具条件和试运行交付。保留各节点机器契约、原始来源和旧包快照；配置阶段的线上核对不作为运行时联网能力验收。

## Harness 验收

按类型参考增量：376/376 回归通过，六份类型参考经实际角色加载器读取；两包角色读写权限和七处人工置顶块保持原样。售后修订示例已在真实飞书核对目录、正文、三张表和 Mermaid PNG，390px 窄窗正文换行、宽表使用飞书原生横向滚动；这不等同手机 App 验收。版本冲突与同内容幂等结果见[分类文档验收](../archive/acceptance/2026-12-03-document-type-references.md)。正式工作流生成质量与常驻部署另验。

文档质量增量：373/373 完整回归通过，覆盖新标题、新绑定图片模式、真实 Mermaid／嵌套字面围栏区分及新旧 pending 恢复。真实预检生成规范与示例，读回原生标题、表格与图片且无示例源码，同内容重投不改 ID／修订号；本地阅读校样和真实客户端外观分开记录，见[文档质量验收](../archive/acceptance/2026-12-03-project-document-quality.md)。

- 新文档第一次同步只创建一份；相同内容重试不插入、删除或重建。
- 修改第二节后第一、三节 `sha256` 与一级块 ID 均不变，第二节旧块被替换且不会重复追加。
- 模拟插入成功后进程崩溃，再调用同步可从远端块数量、类型、文本与旧块位置恢复；模拟删除成功后崩溃亦可恢复，不重复删除。篡改插入块文本或类型必须拒绝恢复。
- 新旧文档正文不含 `CrewOS-Section`；旧 v2 标记逐块清理且其他块 ID 不变，标记删除丢响应可恢复，人工改标记或增加陌生块则不删除。
- 远端人工编辑导致 revision 漂移时，任何插入/删除前都停在冲突错误；旧块不连续或出现陌生块也停止。负责人稍后用 `/status` 查询时仍能看到冲突原因和处理顺序，其他成员不会收到重试指引。
- `test/doc-delivery-recovery.test.ts` 用隔离 SQLite、真实工作流和模拟 Docx 检查冲突、重启、有限重试及负责人恢复。模拟十分钟并补充两条话题消息，同一冲突只触发一次版本读取和一次提示。已同步的旧文档即使保留同步标记，修订变化后也不能直接确认交付。
- 旧版无映射绑定的不同内容明确拒绝自动覆盖，避免损失可能存在的批注。
- 迁移旧文档时，旧 Markdown/marker/revision/块序任一项不匹配即不写本地映射，远端零编辑；匹配后仅补 map，再改第二节时第一、三节旧块 ID 保持不变。
- 配置渲染器时，合法 Mermaid fence 在同节生成 PNG Image 块；上传和 `replace_image` 成功后才记入 hash 映射，插入/绑定丢响应重试不重复可见块。未配置时保留代码块且明示降级。只有真实租户验收后才能宣称图片展示完成；原生画板另验。
- 常驻服务配置了渲染器却缺少浏览器、路径错误、版本不符或固定合成图无法生成 PNG 时，安装命令在停旧服务前失败；未配置时仍可启动并采用代码块降级。精简 `PATH` 下的渲染命令能找到与服务相同的 Node。
- 上传接口返回 HTTP/业务错误时，仅显示脱敏数值码并保留 pending；错误对象即使带请求体、授权头或服务端消息也不得出现在日志和异常文本中。
- Image 创建成功后若读回 revision 与预期或响应不符，错误只含安全整数 revision 和固定操作名，pending 保持原样；重试不得创建第二个可见 Image 块。
- 同一章节的正文变化、Mermaid 代码未变时，第二次 Image 创建应使用新 token；飞书幂等响应不会指向上一版 Image 块，第一、三节块 ID 保留。
- 在创建文档、章节写入和图片处理期间触发停止时，不发起下一次远端调用；仍保留可以恢复的本地 binding/pending，重试不重复可见块。
- SQLite 发布事务失败时不调用本适配器；文档写入成功而 outbox 确认失败后，重启重试同一内容并确认，无重复远端写入。
- 短暂重叠的新旧工作流进程必须按项目租约串行访问本适配器；上一版 outbox 未确认时不得产生并投递下一版，否则不同进程各自的内存锁不能保护 `section_map_json`。
- 按类型写作增量须分别检查范围、架构、审计和交付手册：能够指出所用参考、本篇任务与章节承接，内容满足各自节点契约；结构齐全但职责、依据或实际操作有断点时不算通过。未知类型没有匹配参考时不虚称已检索或已读模板；正文中的业务参数不得从外部模板直接当作已确认事实。售后示例的配置阶段来源核对、内容审校与真实飞书成品检查分别留证，本条不据历史 373/373 宣称完成。

**完成判定**：离线测试和真实飞书回归分别留证；本页状态及[模块索引](README.md)按实际结果更新。

工作流侧投递 outbox 的[离线记录](../archive/acceptance/2026-11-30-feishu-doc-delivery-outbox-offline.md)只证明持久重投和伪造适配器行为；[测试租户记录](../archive/acceptance/2026-11-30-feishu-doc-delivery-outbox-live.md)记录同一文档的真实更新及本地 ACK 故障。租约修复后的真实重叠进程回归仍待执行。
