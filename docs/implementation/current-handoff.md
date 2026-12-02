# CrewOS 当前交接 · 2026-12-02

本页供下一位 Coding Agent 接手当前阶段。需求基线仍是[四册原始规范](../source/00-总览导航与阅读索引.md)，逐模块现状以[模块索引](../modules/README.md)为准；本页只记录最近的合并、运行证据和下一步。用户确认的推进顺序是 PR17 → PR16 → PR13，前两项已合并，PR13 仍是 Draft。

**本轮收尾状态**：用户要求做好交接收尾，开发与现场测试已停止。服务器 SSH 排障按用户要求暂停。本机候选业务 Bot、控制台和报名测试页均已退出，隔离数据库与工作区已一致性备份。下一步是核对 Pi 文档返工的未知费用，不能先发模型重试或终审批准。

## 有效目标与工作约定

- CrewOS 是[公开 GitHub 仓库](https://github.com/pengcong2020520/crewOS)。模块先有 spec / plan / harness，按 PR → CI/CD → 回归 → 合并推进。
- **所有验收都在真实飞书里模拟负责人操作跑通**：由 Agent 操作已登录的飞书桌面端发命令、点卡片、打开链接，不让用户逐条发送测试话术，也不能用离线替身或合成调用代替。现场测试需要暂停常驻业务 Bot 时先征得用户同意，结束后恢复并对比主库计数。
- `docs/source/` 保存原附件原文；新判断写入 `docs/implementation/`。每次模块改动先更新对应 `docs/modules/` 文件，之后运行 `npm test`。
- 本机 `.env.local`、数据库、签名状态、草稿和导出的 `.crew.zip` 均不得提交；复制进测试客机的凭据不得输出，测完删除客机。权限与服务入口见[配置参考](../reference/configuration.md)，项目规则见[AGENTS.md](../../AGENTS.md)。

## 代码基线与工作树

- 本次 `git fetch origin` 后，`origin/main` 为 `0a1f35b`（PR28 交接更新），功能基线是 `158da64`（[PR16](https://github.com/pengcong2020520/crewOS/pull/16)，2026-11-30 17:32 UTC 合并），前一合并是 `bd973b4`（[PR17](https://github.com/pengcong2020520/crewOS/pull/17)）。该主线合并后的历史本地回归为 282/282。
- PR13 的主线整合和两项 Pi 现场修复已推送到 `codex/runtime-adapters-acp-openclaw`。执行器代码提交为 `69b1acf`；此前验收记录提交 `fad2fde` 的 CI/CD 五项全部通过。当前交接提交和检查状态以 PR13 的实际 HEAD 为准；PR 仍为 Open / Draft，未合并、未部署常驻服务。
- 本次工作树为 `/Users/juliya/.codex/worktrees/pr13-runtime-main/crewOS`，本地分支 `codex/pr13-main-integration`。它从 `origin/main` 新建后整合 PR13，未在主目录切分支。接续本现场可复用此工作树；私有数据依赖原根目录，暂不要移动或归档工作树。
- `/Users/juliya/crewOS` 的旧 PR17 分支和未完成合并本轮未处理，不要在该主目录继续候选测试。私有 `crews/pr13-pi-canary/` 已加入本地 Git exclude；它及 `.env.local`、数据库、草稿均不进入提交。
- PR17：W-06 本机只读双版本逐行 Diff，真实飞书文档修订证据见[验收记录](../archive/acceptance/2026-11-30-web-artifact-revisions-live.md)。
- PR16：飞书终审批准后，独立账户的 rootless 预览网关自动启动预览容器，业务 Bot 在原话题回帖地址，W-07 显示同一租约。五角色项目 P-0003 在生产形态的 Lima 客机中走通了打回、同一 Docx 原位修订和预览全链路，实测发现的 6 处缺陷已随 PR 修复（团队包升至 0.2.3），详见[预览验收记录](preview-feishu-live-acceptance-2026-12-01.md)。预览部署只能在 Linux daemon 所在主机或同一 Linux VM 中执行；测试客机已删除。

## 常驻服务（另一主机，历史信息）

- 2026-12-01 的交接记载该主机目录 `~/Documents/ChatGPT/crewOS` 为 `c2a2e1b`，常驻服务从其 `dist/` 运行，**PR17、PR16 当时未部署到常驻服务**；本机无法实时核实该目录或主库。升级仍需用户决定及新的备份。上一轮核对的 4 个停在关口项目均有团队包快照。macOS 升级本身不会提供 Linux 预览网关。
- 业务 `cn.crewos.feishu-business` 与管理员 `cn.crewos.feishu-admin` 是同一主目录的两个 LaunchAgent。2026-12-01 12:37 UTC 主机重启后两者自动启动：管理员首次启动时 DNS 未就绪（`ENOTFOUND open.feishu.cn`），以退出码 1 退出，被 launchd 拉起后连接成功；业务服务连接 1 个准入群。12:57 UTC 只读核对主库：`quick_check=ok`，done 4 / stopped 6 / waiting_gate 4，1 个群配置，0 执行租约，与 PR16 测试前基线一致。
- 只读查看用 `npm run service:status`、`npm run admin:service:status`。不要在主目录切分支或跑候选测试；`data/` 是常驻运行数据。
- **没有现成的回滚备份**：PR15 升级前放在 `/private/tmp` 的一致性备份已随重启清除。升级前须先做新的一致性备份。

用户在本轮测试前确认另一主机的所有 Bot 已暂停。本机候选现在已退出，不再占用同一应用的长连接；另一主机常驻 Bot 的恢复、服务状态和主库计数尚需在该主机执行并核对，本轮不能宣称已恢复。拟部署服务器的 root SSH 密钥授权仍未打通，用户已要求暂停此排障，本轮没有部署服务器。

## PR13 已完成与当前阻断

- 8 处主线冲突已组合解决；保留主线终审、outbox、预览、管理员造队与包激活门禁。现场修复了 Pi 首关打回意见漏读，以及已通过的未修改输出没有重提交时的有界补齐反馈，完整回归为 342/342。
- 五个 Pi 角色曾完成首轮：首关批准、独立 Docker 测试 10/10、审计 PASS、交付 Docx v1 / revision 4 都已在真实飞书核对。页面的报名、防重、12 人上限、刷新和服务重启后持久化已在 Chrome 实测；这只是本机交付应用，没有自动预览或服务器部署。
- 终审打回后，`compose_delivery_doc` 于北京时间 2026-12-02 01:53–02:09 超时，错误 `PI_TIME_LIMIT`。当前为 `failed/compose_delivery_doc`、`MODEL_ATTEMPT_UNKNOWN_OUTCOME`；累计已知费用 $0.07452908，最后一段供应商费用未知。未调和、未发布 v2、未终审批准。
- 当前库只有 **4 个完成书签**：协调、架构、研发、审计；文档首轮书签已因终审打回清除。正式产物修订 13 条，文档绑定 1 个、delivered outbox 1 个，执行与预览租约均为 0，`quick_check=ok`。候选重启后真实飞书 `/retry` 回帖核账前不能重试，模型尝试数仍为 11。
- 候选长连接曾间断收不到帧，重启后恢复；根因未确认。Pi 请求超时的供应商侧原因也未确认。不能用加大时限或清理尝试标记代替核账。

完整证据见[PR13 主线整合与现场记录](pr13-main-integration-2026-12-02.md)。

## 私有现场保存与恢复

本机 `data/handoff/pr13-2026-12-02/` 已保存 SQLite backup API 生成的一致性数据库、包快照/角色工作区/修订/页面测试数据归档、哈希回执和本机接续说明。目录为 0700，备份及回执为 0600。凭据只保留原 `.env.local`（0600），没有打进归档或提交。

私有项目 UUID、未知 attempt ID、原 Docx ID 与精确路径在该目录的 `receipt.json` 和 `README.md`，不写入公开交接。原始 `data/pr13-pi-live.sqlite`、`workspace/`、团队包和配置也保留，正常接续使用原现场，不先覆盖为备份。跨根恢复尚有绝对 `storage_dir` 缺口，不承诺搬到新主机即可续跑。

## 尚未完成

| 事项 | 现状 | 下一步的门禁 |
| --- | --- | --- |
| [#13 · Pi / ACP / OpenClaw 适配器](https://github.com/pengcong2020520/crewOS/pull/13) | Draft，已整合当前 main，无合并冲突；Pi 五角色首轮交付通过，终审文档返工超时；ACP 真实初始化失败，OpenClaw 仅假 Gateway | 先核对未知尝试费用并调和，再从真实飞书重试文档节点，验同一 Docx 原位 v2 与最终批准；ACP/Gateway 分别保留外部门禁，可考虑独立 Pi 切片 |
| 团队包快照绝对路径 | `crew_packs.storage_dir` 存绝对路径，换主机或换运行根恢复备份后旧项目报 `PACK_STORAGE_PATH_INVALID`，连 `/stop` 都不能执行 | 独立小 PR：改为相对路径或按包 ID 与哈希推导，并验证跨根恢复 |
| 预算暂停提示 | 回帖只说“用 /budget 查看”，不给 `/budget raise … restart` 用法 | 独立小 PR，飞书实测提示文本 |
| 沙箱挂载检测 | 工作区不在 Docker 可见路径时，研发测试只报找不到文件 | 加固项 `SANDBOX_SOURCE_NOT_MOUNTED` |
| 其他未验收 | 物理 Linux 主机与跨主机备份恢复、管理员热修的发布与续跑（只到“批准待发布”）、生产 Web 授权、跨机器签名信任 | 见[模块索引](../modules/README.md) |

以上两个小 PR 与 PR13 的先后，用户尚未确定。

## 下一位 Agent 的起点

1. 先读[README](../../README.md)、本页、[模块索引](../modules/README.md)、[PR13 证据](pr13-main-integration-2026-12-02.md)和本机私有接续说明。`git fetch origin` 后核对 PR13 的 HEAD、检查与 Draft 状态，保留原工作树和私有数据。
2. 先核对 OpenCode Go 的 gpt-6-luna 01:53–02:09 请求最终费用；其中 $0.00454818 已入账，只登记确认的未入账部分。调用现有 `WorkflowRunner.reconcileUnknownAttempt`，使用原 attempt ID、负责人身份与真实账单引用；调和后仍须显式 `/retry`，不能直接改为 queued/done、删事件或伪置费用为 0。该方法尚无飞书命令，详见[持久工作流](../modules/08-durable-workflow.md)。
3. 重启本机候选前，先确认另一主机业务 Bot 再次暂停，同应用只保留唯一业务长连接。使用原隔离数据库和本地私有包，不在生产主库重试。启动命令和只读核对在本机私有说明中；先用真实飞书 `/status P-0001` 确认当前项目，再 `/retry P-0001`，核对源码/审计书签不重跑、同 Docx v2 同步和终审卡。
4. 打开同一交付文档验证修改后再在真实飞书批准，核对 done、费用、outbox 与租约。仍不可据此宣称 ACP/Gateway、OS 隔离或常驻部署完成。测试结束退出候选，恢复并核对另一主机常驻服务与主库；如需升级，先备份再另行决定。
5. 新的独立开发仍从 `origin/main` 新建工作树。旧 `preview-compose-isolation` 与 `web-artifact-revisions` 已合并且落后；换根恢复本现场须先解决包快照绝对路径问题。Linux 预览拓扑见[PR16 记录](preview-feishu-live-acceptance-2026-12-01.md#环境与拓扑)，业务服务与网关共用默认 `data/crewos.sqlite`。
