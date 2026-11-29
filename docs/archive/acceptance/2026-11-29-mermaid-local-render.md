# Mermaid 本地 PNG 渲染检查（2026-11-29）

本记录只验证本机渲染器，不是飞书文档图片验收。以 `PUPPETEER_SKIP_DOWNLOAD=1` 在 `/tmp/crewos-mmdc` 安装 `@mermaid-js/mermaid-cli@12.2.0`，通过 `PUPPETEER_EXECUTABLE_PATH` 指向本机 Google Chrome，然后调用 `MmdcRenderer.render('graph TD\\nA[需求]-->B[交付]')`。

当前 2 倍渲染参数返回 336 × 292 像素、5029 字节 PNG，文件签名为 `89504e470d0a1a0a`。飞书 Image 块创建、素材上传、`replace_image` 和 UI 显示仍需在测试租户按[预检步骤](../../implementation/feishu-doc-preflight.md)验收。
