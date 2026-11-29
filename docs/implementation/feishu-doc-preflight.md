# 飞书文档局部修订：测试租户预检

此脚本留给操作者在飞书测试应用上运行。它会新建并分享一份测试文档到 `FEISHU_TEST_CHAT_ID` 指定的群，不触碰现有项目文档；不会打印 App Secret。先检查 `.env.local` 已配置 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_TEST_CHAT_ID`，可选 `FEISHU_DOMAIN=feishu|lark`。不要把 `.env.local` 或输出的临时 SQLite 文件提交到仓库。

```bash
npm ci
npm run build
node --env-file=.env.local scripts/feishu-doc-preflight.mjs prepare
```

成功时输出 `prepare_passed`、新文档链接和临时数据库路径。该阶段实际执行：首次同步三节、只改第二节、同内容重试，以及分别模拟“远端插入成功但响应丢失”和“远端删除成功但响应丢失”后的 pending 恢复；脚本逐项断言第一、三节的 hash 和块 ID 不变。

接着在**该新建测试文档**中手动改一个字，使用上一步输出的 `databasePath` 执行：

```bash
node --env-file=.env.local scripts/feishu-doc-preflight.mjs verify-conflict /tmp/crewos-doc-preflight-.../state.sqlite
```

成功时输出 `revision_conflict_passed`。如果尚未人工修改文档，脚本以 `PREFLIGHT_NO_MANUAL_EDIT_DETECTED` 结束，避免误写。真实租户仍需人工检查文档外观、批注是否保留，以及 `CrewOS-Section` 同步标记的展示体验；此脚本不验证 Mermaid 原生画板或图片渲染。
