# macOS 常驻服务的 Mermaid 图片运行时

飞书文档同步器可把 Mermaid 图插入为 PNG 图片。此功能是可选的：未配置时保留可读的 Mermaid 代码块。以下步骤适用于已安装 CrewOS 的 macOS 测试服务；所需飞书权限见[文档同步配置](../reference/feishu-doc-sync-config.md)。

1. 在仓库根目录运行 `npm run mermaid:install`。命令按 `scripts/mermaid-runtime/package-lock.json` 安装 `@mermaid-js/mermaid-cli@12.2.0`，跳过浏览器下载。安装目录在仓库内，不在临时目录；升级或重建仓库后重新执行。
2. 在权限为 `600` 的 `.env.local` 中设置以下两项。第一个值须替换为当前仓库的**绝对路径**；第二个值是本机 Chrome 可执行文件的路径。

   ```dotenv
   CREWOS_MERMAID_CLI_PATH=/absolute/path/to/crewOS/scripts/mermaid-runtime/node_modules/.bin/mmdc
   PUPPETEER_EXECUTABLE_PATH=/Applications/Google Chrome.app/Contents/MacOS/Google Chrome
   ```

3. 运行 `npm run mermaid:check`，应看到 `{"mode":"png","version":"12.2.0"}`。命令会用固定合成图试渲染一张 PNG。随后运行 `npm run service:install` 和 `npm run service:status`；安装命令会在停止旧 LaunchAgent 前检查两条路径、可执行性、CLI 版本及 PNG 试渲染。检查失败时旧服务继续运行。若有意使用代码块降级，移除 CLI 变量后检查结果应为 `code-block-fallback`。
4. 在准入测试群发起一条会生成 Mermaid 图的**新项目**，打开 Bot 交付的飞书文档，确认图像而非仅有代码块。应用需已发布 `docs:document.media:upload`；先前以代码块同步的文档不会因重启自动补图。

CLI 在本机 Chrome 中渲染，适用于当前测试租户；生产部署仍需单独验收无网隔离的渲染环境。程序限制 Mermaid 源码大小、外部 URL 和指令，超时或失败会保留文档同步状态供排查，不应把本机预检视为生产隔离验收。
