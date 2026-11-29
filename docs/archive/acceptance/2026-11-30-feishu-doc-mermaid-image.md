# 飞书 Docx 章节修订与 Mermaid 图片实测（2026-11-30）

主集成代理在已发布 `docs:document.media:upload` 应用权限的飞书测试租户，使用全新临时数据库 `crewos-doc-preflight-H0VT5B/state.sqlite` 和新建测试文档，配置固定版本 `@mermaid-js/mermaid-cli@12.2.0` 及本机 Chrome，运行 `scripts/feishu-doc-preflight.mjs prepare`。脚本返回 `prepare_passed`，本地文档 revision 为 16。初次写入、只改第二节、相同内容重试、插入与删除响应丢失后的恢复均通过；脚本断言第一、三节的章节映射及一级块 ID 不变，第二节旧块被替换，唯一文档绑定不变。

该预检还完成 Image 块创建、`docx_image` 素材上传和 `replace_image`。主集成代理通过已登录的 Chrome 在飞书文档界面目视确认第二节显示“需求→交付”图像，因而本记录可确认 Mermaid **PNG 图片**在测试租户可视；它不是飞书原生可编辑画板。

随后主集成代理在同一文档第三节人工插入“（人工编辑冲突测试）”，运行 `verify-conflict` 返回 `revision_conflict_passed`：本地 revision 16、远端 revision 17。同步器未覆盖该人工编辑。独立新文档预检此前定位出第二次创建 Image 时复用旧 `client_token` 的问题：旧响应 revision 3、请求基准与远端均为 6。修复将 Image 创建 token 绑定本次基准 revision；离线 Fake Docx 用飞书幂等缓存行为复现并守住不重复创建。

界面还显示每节较长的 `CrewOS-Section` 明文锚点，阅读体验待改进。该标记当前承担写后响应丢失时的章节验真功能，未在本次已验路径中更改。旧版文档保守迁移、现存批注锚点保留、原生画板、生产隔离渲染环境不属于本次真实验收。
