# PR22 候选版 Mermaid 图片测试租户预检（2026-11-30）

在 PR22 候选工作树安装独立锁定的 `@mermaid-js/mermaid-cli@12.2.0` 后，主集成代理使用本机 Chrome、现有飞书测试应用凭据和 `scripts/feishu-doc-preflight.mjs prepare` 验证文档适配器。脚本返回 `prepare_passed`、文档 revision `16`、`mermaidImage=image_api_completed_check_visual_in_ui`。该脚本同时断言章节局部修订、相同内容幂等和写入响应丢失后的恢复。

新建的[飞书测试文档](https://feishu.cn/docx/AOTudr98NoXDbZxk6JXcZJ1Hnsh)在第二节包含 Mermaid 代码和对应 PNG。主集成代理通过已登录的飞书页面目视确认图片中的“需求 → 交付”节点与连线完整显示。因此，此次验收覆盖了 **PR22 候选代码、本地固定版本渲染器、真实飞书 Docx 图片上传及可视结果**。

该脚本直接调用 `FeishuDocSink`，没有从常驻 LaunchAgent 接收群消息或生成工作流交付文档。此记录不代表常驻服务已启用 PNG，也不证明生产环境的无网隔离渲染。合并后仍需从常驻服务发起一个含 Mermaid 的新测试项目，核对其新交付文档中的图片。
