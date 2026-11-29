# 旧版飞书文档章节映射迁移

旧版已同步文档只保存整篇内容 hash 和 `CrewOS-Sync` 正文标记，没有章节块 ID。首次不同内容改稿会返回 `FEISHU_DOC_LEGACY_MAP_REQUIRED`。迁移需要找到**当时写入的原版 Markdown**；当前工作区文件如果已经被新稿覆盖，不能拿来冒充旧稿。

停止 CrewOS 服务并保留 SQLite 备份后，在服务所在机器构建项目。`preview` 不改飞书文档或章节映射，校验旧稿 SHA256、本地旧 hash、远端 marker、revision，以及 Markdown 转换后与远端一级块的类型和文本顺序：

```bash
npm run build
node --env-file=.env.local scripts/feishu-doc-migrate.mjs preview /path/to/crewos.sqlite <project-id> <artifact-id> /path/to/original-old.md
```

只有输出 `migration_preview_passed` 时再执行：

```bash
node --env-file=.env.local scripts/feishu-doc-migrate.mjs apply /path/to/crewos.sqlite <project-id> <artifact-id> /path/to/original-old.md
```

`apply` 重新做全部检查并复核 revision，然后只把章节块 ID 写入本地 `section_map_json`，不修改飞书文档；成功输出 `migration_applied`。随后可在同一文档上同步新稿。如果旧稿不可得，或块布局、marker、revision 任一不符，命令停止；需人工确定保留批注与改稿范围，不能自动覆盖。命令只读取本地 `.env.local` 中的应用凭据，不输出密钥。
