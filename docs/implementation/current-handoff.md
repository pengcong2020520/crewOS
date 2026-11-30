# CrewOS 当前交接 · 2026-11-30

本页供下一位 Coding Agent 接手当前阶段。需求基线仍是[四册原始规范](../source/00-总览导航与阅读索引.md)，逐模块现状以[模块索引](../modules/README.md)为准；本页只记录最近的合并、运行证据和下一步。本阶段已在 PR15 后收尾，未验收分支保持 Draft。

## 有效目标与工作约定

- CrewOS 是[公开 GitHub 仓库](https://github.com/pengcong2020520/crewOS)。用户要求模块先有 spec / plan / harness，按 PR → CI/CD → 回归 → 合并推进，并以真实飞书链路验证业务体验。飞书操作可以通过已登录电脑的 Computer Use 完成，无须让用户逐条发送测试话术。
- `docs/source/` 保存原附件原文；新判断写入 `docs/implementation/`。每次模块改动先更新对应 `docs/modules/` 文件，之后运行 `npm test`。不要把离线替身的通过写成外部服务已验收。
- 本机 `.env.local`、数据库、签名状态、草稿和导出的 `.crew.zip` 均不得提交；继续使用[配置参考](../reference/configuration.md)中的权限与服务入口，不在聊天或文档中展示密钥值。项目规则见[AGENTS.md](../../AGENTS.md)。

## 已合并并部署的基线

- [PR15 · 管家 Bot 与 CrewForge](https://github.com/pengcong2020520/crewOS/pull/15) 于 2026-11-30 合并，代码基线提交 `c89a5c4`。本机主目录对该提交执行 `npm ci`、`npm test` **264/264**、`npm run check`，并重新启动业务服务；PR15 exact HEAD 的 GitHub package/test/test **3/3** 通过。合并不代表下面列出的 Draft 分支已交付。
- 业务 `cn.crewos.feishu-business` 与管理员 `cn.crewos.feishu-admin` 是同一主目录的两个独立 macOS LaunchAgent，使用不同飞书应用、同一 SQLite 库。2026-11-30 约 13:02 CST 核对两者均为 `running`；管理员手动重启时旧进程退出、只剩一个管理员长连接。随后在「CrewOS 管家隔离联调」群主屏结构化 @管理员发送 `/forge help`，Bot 在该消息话题返回命令帮助。**异常崩溃后的自动恢复尚未现场验证。**
- 从主目录只读查看：`npm run service:status`、`npm run admin:service:status`。主库当时 `PRAGMA quick_check=ok`、14 项目、1 个业务群配置、0 执行租约；这些数量会随运行变化。PR15 升级前有本机私有一致性备份 `/private/tmp/crewos-main-pr15-backup-20261130/crewos.sqlite`，回滚前须核实文件仍在且确认当前 WAL 状态。
- 两套应用配置在主目录私有 `.env.local`，文件与管理员 plist 均为 `0600`。管理员凭据已从本机原有私有来源安全复用；[管理员常驻配置](../reference/configuration.md#独立管理员应用)列出必填键，不要复制或输出其值。旧的前台管理员候选均已停止；再次联调同一应用前先检查唯一长连接。

## 真实验收与边界

- [F-0003 造队与生成团队业务链](../archive/acceptance/2026-11-30-f0003-crewforge-live.md)：隔离管理员群四步造队、6/6 真实模型基础评测、一次性卡片批准与固定 ZIP；同包在隔离业务群完成 `/new`、两道人审、审计 BLOCK 与重试、两次终审打回、三份飞书 Docx 原位修订和最终确认。需求仅涉及虚构活动的文档设计，未举办活动。
- [合成热修审批](../archive/acceptance/2026-11-30-admin-hotfix-approval-live.md)：真实飞书告警卡、原话题审阅和一次批准，数据库只到 `approved_pending_release`；源包、失败项目和模型调用均未变。现场曾发现飞书发送 `uuid` 最长 50 字符，PR15 改为稳定 36 字符；旧超长且结果未知的待发送记录保留人工核对，不自动换键重发。
- [多模态入站](../archive/acceptance/2026-11-30-pr14-multimodal-live-feishu.md)已在原话题实测 PDF、Word、Excel、图片的登记和来源引用；当前图片无视觉 provider 时进入 `needs_vision`。完整 OpenClaw、ACP、自动热修发布、跨机器签名信任、生产 Web 授权均未验收。

## 尚在 Draft 的 PR

| PR | 已有证据 | 合并前的真实门禁 |
| --- | --- | --- |
| [#17 · W-06 产物修订与 Diff](https://github.com/pengcong2020520/crewOS/pull/17) | 真实飞书文档修订、隔离浏览器合成 Diff；旧分支 CI 通过 | 先同步 PR15 主线并跑组合回归，修模块索引的旧状态；若只交付本机只读 W-06，需在 PR 中明确范围。生产 SSO 仍未完成。 |
| [#16 · W-07 预览与 Compose](https://github.com/pengcong2020520/crewOS/pull/16) | HEAD `4f14e87`，本地 192/192、CI test/preview-image 2/2；合成双项目 fixture 已提交 | 与主线冲突，建议 #17 后手工整合。独立 Lima 的 Docker 安装在 `apt update` 超时，本轮未启动 Compose、真实租约/容器或浏览器预览；双租约隔离、清理和备份恢复均未验收。临时 VM 已删除。 |
| [#13 · Pi / ACP / OpenClaw 适配器](https://github.com/pengcong2020520/crewOS/pull/13) | HEAD `8a444ec`，本地 272/272、CI 3/3；Pi 双角色隔离飞书链已完成 | 五角色 Pi 真实链停于审计 BLOCK；ACP 未完成真实初始化，OpenClaw 仅假 Gateway。与 PR15 在 registry、workflow、入口、schema、配置文档有五处文本冲突，须手工组合并分别完成真实适配器验收。 |

## 下一位 Agent 的起点

1. 先读[README](../../README.md)、本页、[模块索引](../modules/README.md)及相关模块 spec；只读核对 `git status`、`git log -1`、上述两个服务状态和三个 Draft PR 的最新 CI/冲突状态。不要把本页的运行状态或测试计数当成永久状态。
2. 优先处理 #17 的主线同步、文档状态和组合回归；再处理 #16 与 #17 的界面冲突及真实预览租约。#13 需要独立的真实适配器门禁，可拆成更小的 Pi 切片。每项仍按 spec → 实现 → harness → PR CI/CD → 合并推进。
3. 现场测试继续使用隔离群、独立数据库和唯一飞书长连接。主目录 `data/` 是常驻运行数据；不要用候选测试覆盖它。PR15 工作树内还有三个未跟踪的 `crews/forge-*` 现场草稿，清理前须检查独有内容。
