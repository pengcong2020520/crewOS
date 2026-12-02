# CrewOS 当前交接 · 2026-12-02

本页供下一位 Coding Agent 接手当前阶段。需求基线仍是[四册原始规范](../source/00-总览导航与阅读索引.md)，逐模块现状以[模块索引](../modules/README.md)为准；本页只记录最近的合并、运行证据和下一步。用户确认的推进顺序是 PR17 → PR16 → PR13，前两项已合并，PR13 仍是 Draft。

**最新状态：Pi 项目终审已完成。** 用户登录供应商后，Agent 核对三段逐次回执，补记未入账 $0.00311360 并闭合原未知尝试。用户确认另一主机业务 Bot 仍暂停后，本机唯一候选从真实飞书原话题重试文档节点，原 Docx 更新到 v2 / revision 25，终审卡批准后项目为 done / done，飞书完成回帖已核对。累计记账额 $0.08815390，5 个 Pi 书签完成，执行/预览租约和未闭合尝试均为 0。本机候选已退出，最终现场另行备份；服务器排障仍暂停。

## 有效目标与工作约定

### 2026-12-02 本机接续

用户确认其他电脑 Bot 全部下线，并授权本机恢复两套 Bot、通过已登录飞书补实测。工作树 `/Users/cleverless/.codex/worktrees/pr13-live-resume/crewOS` 从 `origin/main` 新建，再快进整合 PR13；主目录保留旧部署，未切分支。下方 `/Users/juliya/` 的 Pi 终审与私有备份记录属于另一台电脑，不可将其路径当成本机现场。

- 本机管理员 `/forge help`、常驻业务群主屏 `/help` 已在飞书客户端收到回帖。候选测试按同应用唯一连接切换，主库计数基线保持 done 4 / stopped 6 / waiting_gate 4、1 群、0 执行租约。
- 新独立 Pi 合成项目实测 `/stop`：本地取消记录延迟 8ms，保留已入账估算 $0.00108991，0 完成书签、0 正式修订、0 执行租约；供应商最终费用未核对，真实未闭合尝试保持原样。重启后 `/retry` 明确拒绝、费用不变，`/budget` 已实测显示待核账提示。停止项目安全调和已补合成回归，调和不能恢复执行。详见[本机实测记录](../archive/acceptance/2026-12-02-pi-stop-resident-resume.md)。
- 固定真实 Codex ACP 的无凭据离线 `initialize` 已修通：只放行 `/etc` 字面路径元数据，文件内容、枚举、宿主读写和网络仍拒绝。线上 ACP、真实模型出站/计费与飞书链仍未验；见[离线初始化记录](../archive/acceptance/2026-12-02-acp-native-offline-preflight.md)。

本轮 Gateway 与在线 ACP 出口仍在隔离预检中；实际 HEAD、CI 与运行服务状态须在接续时重新核对。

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

## PR13 验收结果（最新）

- 8 处主线冲突已组合解决；保留主线终审、outbox、预览、管理员造队与包激活门禁。现场修复了 Pi 首关打回意见漏读，以及已通过的未修改输出没有重提交时的有界补齐反馈，完整回归为 342/342。
- 五个 Pi 角色、两道人审、独立 Docker 测试 10/10、审计 PASS、交付 Docx 与终审打回后的原位修订均通过真实飞书核对。页面的报名、防重、12 人上限、刷新和服务重启后持久化已在 Chrome 实测；这是本机交付应用，没有自动预览或服务器部署。
- 终审文档返工于北京时间 2026-12-02 01:53–02:09 触发 `PI_TIME_LIMIT`，曾以未知结果阻断重试。供应商回执证明三段远端请求成功，前两段与已入账用量匹配，第三段补记 $0.00311360 后恢复。09:08 从真实飞书重试，09:10 终审批准，当前为 done / done，累计记账额 $0.08815390；此前失败及保守估算保留。
- 当前 **5 个 Pi 完成书签**；前四个节点血缘、成本与书签时间未因文档重试而改变。正式产物修订 14 条，文档绑定仍为 1 个，v2 / revision 25；两条 outbox 均 delivered，执行与预览租约、未闭合模型尝试均为 0，`quick_check=ok`。飞书原话题已回帖同一交付链接及约 $0.0882 费用。
- 候选长连接曾间断收不到帧，重启后恢复；根因未确认。Pi 请求超时的供应商侧原因也未确认。不能用加大时限或清理尝试标记代替核账。

完整证据见[PR13 主线整合与现场记录](pr13-main-integration-2026-12-02.md)。

## 私有现场保存与恢复

本机 `data/handoff/pr13-2026-12-02/` 保存初次收尾备份；`provider-receipts/` 保存供应商回执、调和证明与调和后快照；`final/` 保存终审完成后的 SQLite backup、运行现场归档和最终哈希回执。目录为 0700，备份及回执为 0600。凭据只保留原 `.env.local`（0600），没有打进归档或提交。

私有项目 UUID、未知 attempt ID、原 Docx ID 与精确路径在该目录的 `receipt.json` 和 `README.md`，不写入公开交接。原始 `data/pr13-pi-live.sqlite`、`workspace/`、团队包和配置也保留，正常接续使用原现场，不先覆盖为备份。跨根恢复尚有绝对 `storage_dir` 缺口，不承诺搬到新主机即可续跑。

## 尚未完成

| 事项 | 现状 | 下一步的门禁 |
| --- | --- | --- |
| [#13 · Pi / ACP / OpenClaw 适配器](https://github.com/pengcong2020520/crewOS/pull/13) | Draft，已整合当前 main；Pi 受控五角色飞书全链已完成，本机另验急停/预算/重启；ACP 真实无凭据离线初始化已修复，在线模型/出站未验；Gateway 正在隔离预检 | Pi 已完成项目无需重跑；ACP/Gateway、OS 隔离与生产常驻仍有独立门禁 |
| 团队包快照绝对路径 | `crew_packs.storage_dir` 存绝对路径，换主机或换运行根恢复备份后旧项目报 `PACK_STORAGE_PATH_INVALID`，连 `/stop` 都不能执行 | 独立小 PR：改为相对路径或按包 ID 与哈希推导，并验证跨根恢复 |
| 预算暂停提示 | 回帖只说“用 /budget 查看”，不给 `/budget raise … restart` 用法 | 独立小 PR，飞书实测提示文本 |
| 沙箱挂载检测 | 工作区不在 Docker 可见路径时，研发测试只报找不到文件 | 加固项 `SANDBOX_SOURCE_NOT_MOUNTED` |
| 其他未验收 | 物理 Linux 主机与跨主机备份恢复、管理员热修的发布与续跑（只到“批准待发布”）、生产 Web 授权、跨机器签名信任 | 见[模块索引](../modules/README.md) |

以上两个小 PR 与 PR13 的先后，用户尚未确定。

## 下一位 Agent 的起点

1. 先读[README](../../README.md)、本页、[模块索引](../modules/README.md)、[PR13 证据](pr13-main-integration-2026-12-02.md)和本机私有接续说明。`git fetch origin` 后核对 PR13 的 HEAD、检查与 Draft 状态，保留原工作树和私有数据。
2. 读取本机 `final/receipt.json` 并只读核对原库 done / done、$0.08815390、5 个完成书签与原 Docx v2。原调和只发生一次，不重复加账，不对已完成项目再次 `/retry` 或人工改状态。
3. Pi 终审已完成，后续先由用户确定 ACP/Gateway、生产隔离或 Pi 切片的范围。若再做现场测试，先确认另一主机业务连接暂停，同应用只保留唯一业务长连接；使用隔离库，不在生产主库重试。启动命令和核对命令见本机私有说明。
4. 本机候选已退出；另一主机常驻服务恢复及主库计数仍须其本地核对。本轮未升级或部署，不能据此宣称 ACP/Gateway、OS 隔离或生产常驻已完成；升级前先备份再另行决定。
5. 新的独立开发仍从 `origin/main` 新建工作树。旧 `preview-compose-isolation` 与 `web-artifact-revisions` 已合并且落后；换根恢复本现场须先解决包快照绝对路径问题。Linux 预览拓扑见[PR16 记录](preview-feishu-live-acceptance-2026-12-01.md#环境与拓扑)，业务服务与网关共用默认 `data/crewos.sqlite`。
