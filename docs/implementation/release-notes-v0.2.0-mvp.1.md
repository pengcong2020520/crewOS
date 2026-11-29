# CrewOS v0.2.0-mvp.1

本预发布版将飞书测试群的需求接入五角色 MVP 团队包：协调官澄清与范围关口、架构师契约、研发源码与自动测试、独立审计及返工、文档官交付、唯一飞书 Docx 同步和最终负责人关口。模型角色逐一加载声明的 Skill 与 Wiki，并以受限工具写入声明产物；所有步骤保存事件、费用与书签。

研发代码在固定 Node.js 24 镜像的无网、只读、非 root Docker 容器内执行测试；独立审计节点对已发布源码再次运行同一测试。沙箱失败、审计 BLOCK、文档同步失败或未通过最终关口均不得标记交付完成。群主输入框可在项目可唯一归属时直接发送后续补充及 `/status`、`/budget`、`/retry` 等命令。macOS LaunchAgent 负责常驻与异常重启。

自动化回归、真实飞书群、Docker、Docx 和服务重启的逐项证据见 `docs/implementation/full-mvp-live-acceptance-2026-11-29.md`。压缩包包含编译结果、可重建源码、服务脚本、两个版本化 MVP 团队包及本地配置样例，不包含密钥、会话库或工作区数据。解压后需 Node.js 24、Docker、`npm ci` 和独立配置的权限为 `600` 的 `.env.local`；macOS 使用 `npm run service:install` 安装常驻服务。

本版采用开发期直接 Messages 工具执行适配器。OpenClaw / ACP、管理员 Bot、pi-durable、多模态、云文档块级局部修订、Web 指挥台和 CrewForge 尚未完成，不将此预发布版表述为这些模块已验收。
