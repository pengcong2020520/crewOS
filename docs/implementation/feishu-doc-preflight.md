# 飞书文档局部修订：测试租户预检

此脚本留给操作者在飞书测试应用上运行。它会新建并分享一份测试文档到 `FEISHU_TEST_CHAT_ID` 指定的群，不触碰现有项目文档；不会打印 App Secret。先按[配置参考](../reference/feishu-doc-sync-config.md)检查 `.env.local` 中的测试应用凭据和群 ID。不要把 `.env.local` 或输出的临时 SQLite 文件提交到仓库。

若要同时验收 Mermaid **图片**，需提前在独立目录安装精确版本 `@mermaid-js/mermaid-cli@12.2.0`，并提供浏览器可执行文件。此机可用的 Chrome 路径如下；其他环境应换为该环境的浏览器路径。文档图片上传还需测试应用具备 [`docs:document.media:upload`](https://open.larkoffice.com/document/ukTMukTMukTM/uYTM5UjL2ETO14iNxkTN/scope-list) 或[上传素材接口](https://open.feishu.cn/document/server-docs/docs/drive-v1/media/upload_all?lang=en-US)列出的等效权限。以下安装在 `/tmp`，仅用于本次预检：

```bash
PUPPETEER_SKIP_DOWNLOAD=1 npm install --prefix /tmp/crewos-mmdc --no-audit --no-fund @mermaid-js/mermaid-cli@12.2.0
export CREWOS_MERMAID_CLI_PATH=/tmp/crewos-mmdc/node_modules/.bin/mmdc
export PUPPETEER_EXECUTABLE_PATH='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
```

不配置 `CREWOS_MERMAID_CLI_PATH` 时保留 Mermaid 代码块，脚本会输出 `code_only_fallback`；配置后会创建 PNG Image 块、上传并绑定图片 token，脚本输出 `image_api_completed_check_visual_in_ui`，仍需在飞书 UI 目视确认图像展示。此路径生成可视图片，不是可编辑的原生画板。

```bash
npm ci
npm run build
node --env-file=.env.local scripts/feishu-doc-preflight.mjs prepare
```

脚本先输出 `prepare_started` 与临时数据库路径，便于失败后恢复；成功时输出 `prepare_passed` 和新文档链接。该阶段实际执行：首次同步三节、只改第二节、同内容重试，以及分别模拟“远端插入成功但响应丢失”和“远端删除成功但响应丢失”后的 pending 恢复；脚本逐项断言第一、三节的 hash 和块 ID 不变。配置 Mermaid CLI 后，第二节还应有图像和代码块。

若图片上传失败，错误码只含数字 HTTP/飞书业务码或受限传输码，不包含请求或响应正文。例如 `FEISHU_DOC_IMAGE_UPLOAD_HTTP_403_CODE_99991672` 应检查应用权限是否已发布生效；`...CODE_1061044` 应核对图片块 ID；`...TRANSPORT_ECONNRESET` 则先检查网络。失败时同步状态保留 `image_upload` pending，不会另建可见图片块。上传是否已在远端成功仍可能不明，因此再次上传可能产生不可见的孤儿素材。

若首次同步在图片上传处失败，可用上次的临时数据库重跑原文档并验证 pending 恢复，不再创建一份新文档：

```bash
node --env-file=.env.local scripts/feishu-doc-preflight.mjs prepare /var/folders/.../crewos-doc-preflight-.../state.sqlite
```

此恢复入口只接受尚在首次同步阶段的数据库；若已进入后续改稿步骤则拒绝复用。数据库路径仅在本机传递，不提交到仓库。

接着在**该新建测试文档**中手动改一个字，使用上一步输出的 `databasePath` 执行：

```bash
node --env-file=.env.local scripts/feishu-doc-preflight.mjs verify-conflict /tmp/crewos-doc-preflight-.../state.sqlite
```

成功时输出 `revision_conflict_passed`。如果尚未人工修改文档，脚本以 `PREFLIGHT_NO_MANUAL_EDIT_DETECTED` 结束，避免误写。真实租户仍需人工检查文档外观、批注是否保留，以及 `CrewOS-Section` 同步标记的展示体验；此脚本不验证可编辑的 Mermaid 原生画板。
