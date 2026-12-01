# CrewOS 当前交接 · 2026-12-01

本页供下一位 Coding Agent 接手当前阶段。需求基线仍是[四册原始规范](../source/00-总览导航与阅读索引.md)，逐模块现状以[模块索引](../modules/README.md)为准；本页只记录最近的合并、运行证据和下一步。用户确认的推进顺序是 PR17 → PR16 → PR13，前两项已合并，PR13 仍是 Draft。

## 有效目标与工作约定

- CrewOS 是[公开 GitHub 仓库](https://github.com/pengcong2020520/crewOS)。模块先有 spec / plan / harness，按 PR → CI/CD → 回归 → 合并推进。
- **所有验收都在真实飞书里模拟负责人操作跑通**：由 Agent 操作已登录的飞书桌面端发命令、点卡片、打开链接，不让用户逐条发送测试话术，也不能用离线替身或合成调用代替。现场测试需要暂停常驻业务 Bot 时先征得用户同意，结束后恢复并对比主库计数。
- `docs/source/` 保存原附件原文；新判断写入 `docs/implementation/`。每次模块改动先更新对应 `docs/modules/` 文件，之后运行 `npm test`。
- 本机 `.env.local`、数据库、签名状态、草稿和导出的 `.crew.zip` 均不得提交；复制进测试客机的凭据不得输出，测完删除客机。权限与服务入口见[配置参考](../reference/configuration.md)，项目规则见[AGENTS.md](../../AGENTS.md)。

## 代码基线

- `main` 为 `158da64`（[PR16](https://github.com/pengcong2020520/crewOS/pull/16)，2026-11-30 17:32 UTC 合并），其前一合并是 `bd973b4`（[PR17](https://github.com/pengcong2020520/crewOS/pull/17)）。`158da64` 的 GitHub CI 与 CD candidate 均通过；合并后本地回归 282/282。
- PR17：W-06 本机只读双版本逐行 Diff，真实飞书文档修订证据见[验收记录](../archive/acceptance/2026-11-30-web-artifact-revisions-live.md)。
- PR16：飞书终审批准后，独立账户的 rootless 预览网关自动启动预览容器，业务 Bot 在原话题回帖地址，W-07 显示同一租约。五角色项目 P-0003 在生产形态的 Lima 客机中走通了打回、同一 Docx 原位修订和预览全链路，实测发现的 6 处缺陷已随 PR 修复（团队包升至 0.2.3），详见[预览验收记录](preview-feishu-live-acceptance-2026-12-01.md)。预览部署只能在 Linux daemon 所在主机或同一 Linux VM 中执行；测试客机已删除。

## 常驻服务（未升级）

- 主目录 `~/Documents/ChatGPT/crewOS` 仍是 `c2a2e1b`，服务从该提交构建的 `dist/` 运行，**PR17、PR16 尚未部署到常驻服务**。升级会改变用户正在用的 Bot，需用户决定。上一轮只读核对过：4 个停在关口的项目都保存了团队包快照，升级不会让它们找不到包。macOS 常驻服务升级后也不会有自动预览，预览网关需要 Linux。
- 业务 `cn.crewos.feishu-business` 与管理员 `cn.crewos.feishu-admin` 是同一主目录的两个 LaunchAgent。2026-12-01 12:37 UTC 主机重启后两者自动启动：管理员首次启动时 DNS 未就绪（`ENOTFOUND open.feishu.cn`），以退出码 1 退出，被 launchd 拉起后连接成功；业务服务连接 1 个准入群。12:57 UTC 只读核对主库：`quick_check=ok`，done 4 / stopped 6 / waiting_gate 4，1 个群配置，0 执行租约，与 PR16 测试前基线一致。
- 只读查看用 `npm run service:status`、`npm run admin:service:status`。不要在主目录切分支或跑候选测试；`data/` 是常驻运行数据。
- **没有现成的回滚备份**：PR15 升级前放在 `/private/tmp` 的一致性备份已随重启清除。升级前须先做新的一致性备份。

## 尚未完成

| 事项 | 现状 | 下一步的门禁 |
| --- | --- | --- |
| [#13 · Pi / ACP / OpenClaw 适配器](https://github.com/pengcong2020520/crewOS/pull/13) | Draft，HEAD `8a444ec`，旧基线 CI 3/3；Pi 双角色隔离飞书链已完成，五角色 Pi 真实链停于审计 BLOCK；ACP 未完成真实初始化，OpenClaw 仅假 Gateway | 与当前 `main` 在 8 个文件冲突：`pack-runtime-registry.ts`、`workflow.ts`、`feishu-dev.ts`、`schema.sql`、`mvp-fullstack-crew` 的 `crew.yaml` 与 `workflow.yaml`、模块索引、配置参考。须手工组合（注意团队包 0.2.3 的交付约定），再按适配器分别完成真实飞书验收，可拆成更小的 Pi 切片 |
| 团队包快照绝对路径 | `crew_packs.storage_dir` 存绝对路径，换主机或换运行根恢复备份后旧项目报 `PACK_STORAGE_PATH_INVALID`，连 `/stop` 都不能执行 | 独立小 PR：改为相对路径或按包 ID 与哈希推导，并验证跨根恢复 |
| 预算暂停提示 | 回帖只说“用 /budget 查看”，不给 `/budget raise … restart` 用法 | 独立小 PR，飞书实测提示文本 |
| 沙箱挂载检测 | 工作区不在 Docker 可见路径时，研发测试只报找不到文件 | 加固项 `SANDBOX_SOURCE_NOT_MOUNTED` |
| 其他未验收 | 物理 Linux 主机与跨主机备份恢复、管理员热修的发布与续跑（只到“批准待发布”）、生产 Web 授权、跨机器签名信任 | 见[模块索引](../modules/README.md) |

以上两个小 PR 与 PR13 的先后，用户尚未确定。

## 下一位 Agent 的起点

1. 先读[README](../../README.md)、本页、[模块索引](../modules/README.md)及相关模块 spec。只读核对 `git status`、`git log -1 origin/main`、两个服务状态和 PR13 的 CI/冲突状态；本页的运行状态与计数只代表 2026-12-01 的核对。
2. 从 `origin/main` 新建工作树开发。Codex 旧工作树 `preview-compose-isolation`（`4f14e87`）和 `web-artifact-revisions`（`d18c201`）的内容已合并且落后，不要在其上继续。
3. 现场测试继续使用隔离群、独立数据库和唯一飞书长连接；生产形态的客机拓扑、账户与 ACL 做法见[预览验收记录](preview-feishu-live-acceptance-2026-12-01.md#环境与拓扑)。业务服务与网关必须共用默认 `data/crewos.sqlite`，否则网关会静默读空库。
