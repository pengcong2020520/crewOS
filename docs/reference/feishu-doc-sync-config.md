# 飞书文档同步配置参考

| 变量 | 默认值 | 必填条件 | 作用 |
| --- | --- | --- | --- |
| `CREWOS_MERMAID_CLI_PATH` | 未设置 | 需要把 Mermaid 插入为飞书 PNG Image 块时 | 指向绝对路径的 [`mmdc`](https://github.com/mermaid-js/mermaid-cli) 可执行文件；首次渲染时按 `@mermaid-js/mermaid-cli@12.2.0` 精确校验版本。未设置时同步器保留可读的 Mermaid 代码块。 |
| `PUPPETEER_EXECUTABLE_PATH` | 未设置 | macOS 常驻服务启用 `CREWOS_MERMAID_CLI_PATH` 时 | 指向兼容的 Chrome/Chromium 可执行文件；由 Mermaid CLI/Puppeteer 使用。 |
| `FEISHU_APP_ID` | 无 | 使用真实飞书应用时 | 应用 ID；通过本机环境注入。 |
| `FEISHU_APP_SECRET` | 无 | 使用真实飞书应用时 | 应用密钥；只从本机环境读取，不能提交。 |
| `FEISHU_TEST_CHAT_ID` | 无 | 运行文档预检脚本时 | 预检新建文档分享的测试群 ID。 |
| `FEISHU_DOMAIN` | `feishu` | 海外 Lark 租户时 | 设为 `lark`，使用 Lark API 域名。 |

图片路径需要应用具有 Docx 创建与编辑权限，以及[上传图片和文件到文档 `docs:document.media:upload`](https://open.larkoffice.com/document/ukTMukTMukTM/uYTM5UjL2ETO14iNxkTN/scope-list)或[上传素材接口](https://open.feishu.cn/document/server-docs/docs/drive-v1/media/upload_all?lang=en-US)列出的等效权限。文档本身也要允许应用编辑。[常驻服务安装步骤](../implementation/resident-mermaid-runtime.md)使用独立锁文件；[文档预检](../implementation/feishu-doc-preflight.md)验证图片上传和章节修订。仅设置变量不足以证明飞书图片已经显示；生产隔离渲染环境仍待验收。
