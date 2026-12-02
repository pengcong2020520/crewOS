# CrewOS 当前交接 · 2026-12-02

本页供下一位 Coding Agent 接手 PR13 当前阶段（人用说明见 [README](../../README.md)，与 Agent 交接分开）。需求基线见[四册原始规范](../source/00-总览导航与阅读索引.md)，逐模块现状见[模块索引](../modules/README.md)，工程与项目规则见 [AGENTS.md](../../AGENTS.md) 与[配置参考](../reference/configuration.md)。用户确认的推进顺序为 **PR17（已合并）→ PR16（已合并）→ PR13（Open / Draft）**。

## 1. 本机当前事实与代码基线

> 以下“本机”专指当前执行接续的 `cleverless` 主机；历史 `juliya` 主机的现场与路径见第 4 节，**禁止将另一主机路径（`/Users/juliya/...`）或 `final/receipt.json` 当成本机现场**。

### 常驻服务与主库基线（本机）

- **常驻进程状态**：业务 Bot（`cn.crewos.feishu-business`）与管理员 Bot（`cn.crewos.feishu-admin`）两个 LaunchAgent 均已恢复 `running`，各自保持唯一进程；本机候选业务进程已退出，不再占用同应用长连接。管理员 `/forge help` 与常驻业务群主屏 `/help` 已在飞书客户端收到回帖。
- **主库只读核对**：`quick_check=ok`，`done 4 / stopped 6 / waiting_gate 4`，准入群 1 个（`channels 1`），执行租约 `0`（与历史基线一致）。服务状态使用 `npm run service:status` 与 `npm run admin:service:status`；库计数与 `quick_check` 须另做只读 SQL 核对。
- **主目录状态**：本机主目录代码仍为 `c2a2e1b`（未升级，未部署 PR17 / PR16 / PR13，未切分支），常驻服务从其 `dist/` 运行并读写 `data/`。
- **回滚备份限制**：无现成回滚备份（PR15 升级前置于 `/private/tmp` 的一致性备份已随历史重启清除）。任何主目录升级前须先做新的一致性备份，且 macOS 升级本身不提供 Linux 预览网关。

### Git 基线与本机工作树

- **远端主线与 PR13**：`origin/main` 为 `0a1f35b`（PR28 交接更新），功能基线 `158da64`（[PR16](https://github.com/pengcong2020520/crewOS/pull/16)，2026-11-30 17:32 UTC 合并），前一合并为 `bd973b4`（[PR17](https://github.com/pengcong2020520/crewOS/pull/17)）；主线合并后历史本地回归 `282/282`。远端 [PR13](https://github.com/pengcong2020520/crewOS/pull/13)（分支 `codex/runtime-adapters-acp-openclaw`）仍为 **Open / Draft**（未合并、未部署常驻服务）；本次现场开始前绿灯基线 `e4b04de` 为完整 430/430、类型检查与五项 CI/CD 全通过，已包含 Messages 请求账本、Gateway 价格来源及普通原生 ACP 工具夹具。
- **本机工作树**：`/Users/cleverless/.codex/worktrees/pr13-live-resume/crewOS`（从 `origin/main` 新建并快进整合 PR13），本地分支 `codex/pr13-live-resume`。私有 `crews/pr13-resume-pi-canary/` 和 `crews/pr13-messages-ledger-canary/` 不入库。
- **本页对应候选增量**：Messages 会话关联、Luna Code Mode 零供应商工具夹具，以及双 Bot SDK 逐消息配置和业务入口诊断。统一完整回归 **438/438**、`npm run check` 与 `git diff --check` 通过。提交和 CI 以实际 PR HEAD 为准，不把上一批绿灯当作新批检查。接续时须先 `git fetch origin` 重新核对 PR13 的实际 HEAD、CI 检查、Draft 状态与服务进程。

## 2. 本机已验证事实与未验边界

### Pi 隔离库急停、核账与飞书预算实测（已完成）

- **实测结果**：在独立隔离库 `data/pr13-resume-live.sqlite` 对新 Pi 项目实测 `/stop`：本地取消记录延迟 `8ms`，重启后 `/retry` 明确拒绝，`/budget` 显示待核账提示。下载核对三份供应商真实回执后保留原估算并补记取消段 `$0.00028293`，累计保守估算 `$0.00137284`；真实尝试已闭合，项目保持 `stopped`，0 模型重跑、0 完成书签、0 正式修订、0 执行租约。通过本地接口完成调和后，18:32 飞书实测 `/budget` 显示 `$0.0014`、待核提示消失，`/retry` 仍拒绝，主库基线保持不变。详见[本机实测记录](../archive/acceptance/2026-12-02-pi-stop-resident-resume.md)。
- **私有现场与防重复约束**：供应商回执及调和前后 SQLite backup、manifest 存于本机 `data/live-resume/provider-receipts`（目录 `0700` / 文件 `0600`），原现场为 `data/pr13-resume-live.sqlite`。**严禁对上述已完成调和项目重复补记费用或重跑。**

### Messages 两角色真实飞书文档链（已完成，保留两处交互断点）

- **实测结果**：19:31–19:40 操作真实飞书，在独立 `data/pr13-messages-ledger-live.sqlite` 与私有包中完成 coordinator → 范围卡确认 → spec-architect → done/done → 群主屏预算。模型为 `gpt-6-luna`；10 请求/10 provider-reported 回执、2 attempt 全闭合、2 checkpoint、3 产物，累计 `$0.00463994` 与回执合计一致，飞书显示 `$0.0046`，unknown/contractError/lease 均为 0、quick_check ok。仅覆盖文档链，不包括 Docker、应用或 Docx。
- **仍未定位**：首次卡片点击无决定，第二次成功；19:37 话题 `/budget` 无 SDK trace/回复，19:40 群主屏命令成功。已确认 SDK 默认同群合批有丢失独立话题身份风险，候选已改逐条并补诊断，不能据此归因这两次现场。当前会话的电脑控制工具已不可用，修正后的真实 UI 重测尚待恢复工具后执行。
- **收尾**：候选退出、主业务与管理常驻已恢复，主库基线不变；一致性备份 `data/live-resume/messages-final/snapshot.sqlite` 与 `receipt.json` 为 0600/0700。不得重跑已完成项目。详见[Messages 实测记录](../archive/acceptance/2026-12-02-messages-attempt-ledger-live.md)。

### 原生 ACP 预检与单次真实 echo（部分验证，在线沙箱门禁仍在）

- **规则来源**：[模块 12](../modules/12-acp-adapters.md)。
- **已验证项**：
  1. 固定真实 Codex ACP 的无凭据离线 `initialize` 已修通：仅放行 `/etc` 字面路径元数据，文件内容、枚举、宿主读写和网络仍拒绝。详见[离线初始化记录](../archive/acceptance/2026-12-02-acp-native-offline-preflight.md)。
  2. 固定 native ACP `2.12.1` 新真实单次 `echo` 已通过：`input 11125 / output 6 / cacheRead 0`；供应商列表费用 `$0.00139355`，`balance charge 0`；`1 attempt / 1 completed / unknown 0 / 0 tool / 0 permission`；严格 macOS 沙箱仅精确绑定 broker port，parent 持有 key，child 仅持临时 cap，无宿主登录会话。
- **零供应商原生工具**：固定代理在收窄外层 Seatbelt 中完成读取 Input/Skill/Wiki、写入/编辑声明输出与 Node TAP 2/2，18 个边界断言通过。普通 gpt-5.5 对照为 4 次本地 Responses；`scripts/acp-native-tools-preflight.mjs --code-mode` 保留原生 gpt-6-luna Lite 元数据，经固定 V8 host 执行 1 个 JS 单元、3 个真实命令、2 次本地 Responses，TAP/哈希/18 断言同样通过。独审修正 fallback 配置表后已重跑；未放宽外层 profile。两种模式供应商请求均为 0，不接受 `--live`，生产路径未接入，不能冒充真实 Go 工具验收。
- **私有现场与不可重跑约束**：`data/acp-live-preflight` 持久化保存 claim 与 receipts，**不可删除后重试**。
- **未验边界**：上述单次 `echo` **仅证明原生模型出口与计费，不证明工具循环、活动 cancel 或飞书链**；生产门禁 `ACP_ONLINE_SANDBOX_UNVERIFIED` 继续有效。详见[原生回声记录](../archive/acceptance/2026-12-02-acp-broker-native-echo.md)。

### Gateway 零模型预检与沙箱镜像（预检中，未完成）

- **规则来源**：[模块 04](../modules/04-openclaw-bridge.md)。
- **已验证项**：固定 `2026.11.12` 已通过真实 0 模型握手、2 个 canonical session、幂等与零费用查询验证。
- **已修复的真实差异**：`toolOverrides` 的 admin scope、canonical key 与首次 `usage refreshing` 已修；独审发现的旧会话覆写、缓存旧政策、物理会话替换、连接取消后晚到 RPC 和隐式 Codex 运行器绕行也已封堵。修复随 `3b86cc6` 推送并通过 CI。
- **官方 SDK 的真实隔离**：原 Colima 卷满后，在不切全局 context 的 `crewos-pr13` 独立 profile 构建官方镜像。公开 SDK 在两个真实容器中完成私有读写，跨会话/宿主/符号链接越界拒绝，容器公网 socket 返回 `ENETUNREACH`；Gateway 文件 API 可回收相同 hash/content。它证明 SDK 工具与沙箱，不能代替远端 `agent` 调度。私有环境在 `data/pr13-gateway-live/`。
- **进行中与未验边界**：第一次零工具 echo 在供应商外发前被护栏挡住（0 forwards，保留本地 unknown claim）；实际请求包含默认 Tool Search 控制函数。协议夹具已验证 `tools.toolSearch=false` 后实际 0 工具，并拒绝直接或包装的 exec 调用。随后一次真实零工具回声完成 `agent → wait → GATEWAY_OK`。供应商原始回执独立确认输入 3、缓存写入 4939、输出 8、list cost $0.00062167；Gateway 采用较高缓存价估算为 $0.00123905。候选已补四类 token、价格版本/hash及基线/最终计量事件，使用已核 Go 价表计算预算保守上界；原 Gateway 报价只作审计，供应商实收另列且不二次加账。未知路由、计量基线或价格变化会阻断，不能把估价写成实收；模型工具与飞书链仍未验。详见[Gateway 实测记录](../archive/acceptance/2026-12-02-gateway-zero-model-preflight.md)。

## 3. 有效用户授权、暂停指令与工程约束

1. **已获得的本轮授权**：用户确认其他电脑 Bot 全部下线，已授权本机恢复双常驻 Bot 并由 Agent 操作已登录飞书桌面端自动完成真实测试（不让用户逐条发送测试话术）。需要独占同应用长连接执行候选实测时，已有授权先暂停本机主业务 Bot，测试结束必须恢复常驻并再次核对主库计数。
2. **仍有效的暂停指令**：拟部署服务器的 root SSH 密钥授权排障**仍按用户要求暂停**，本轮未部署服务器。
3. **禁止重跑与禁止改账**：严禁重跑已完成付费项目（含另一主机 `$0.08815390` 五角色项目、本机 `$0.00137284` 急停项目、`$0.00463994` Messages 项目与 `data/acp-live-preflight` 单次 echo），严禁重复调账、人工改状态或对已完成付费项目再次发起执行；不得用加大时限或清理尝试标记代替供应商核账。
4. **禁止在主目录切分支或污染生产库**：严禁在本机主目录（`c2a2e1b`）或另一主机主目录（`/Users/juliya/crewOS`）切分支、跑候选测试或修改生产库；隔离测试须使用独立工作树与隔离数据库。
5. **禁止把模拟当实测**：所有飞书全链验收必须操作真实已登录飞书客户端跑通，不可用离线替身、合成调用或局部单测代替全链；不可把未提交候选或构建中镜像写为已完成/已过 CI。
6. **保密与不可提交清单**：本机 `.env.local` / `.env.messages-ledger.local`（0600）、数据库、签名状态、草稿、导出 `.crew.zip`、两个私有 canary 包、私有 `receipt.json` 中的 UUID / attempt ID / Docx ID / 精确本地路径均不得提交；复制进测试客机的凭据不得输出，测完删除客机。
7. **恢复与迁移限制**：`crew_packs.storage_dir` 仍存绝对路径，换主机或换运行根恢复备份后旧项目会报 `PACK_STORAGE_PATH_INVALID`（连 `/stop` 都无法执行），因此不承诺搬到新主机即可续跑，当前工作树与私有现场暂勿移动或归档。
8. **模型费用偏好**：用户要求多用免费模型。开发辅助优先本机免费模型和已确认免费的官方客户端，真实链路优先已有套餐额度；指定协议验收仍须相应模型。已用本机 `qwen3:8b-local` 做辅助审查，结论须经源码与测试核实；[OpenCode 免费聊天模型要求其官方客户端](https://opencode.ai/docs/console/models)，不直接冒充其他 API。
9. **仓库与文档规范**：[公开 GitHub 仓库](https://github.com/pengcong2020520/crewOS)按 spec / plan / harness → PR → CI/CD → 回归 → 合并推进。`docs/source/` 仅存原附件原文，新判断写入 `docs/implementation/`；每次模块改动先更新对应 `docs/modules/` 文件再运行 `npm test`；新独立开发须从 `origin/main` 新建工作树。

## 4. 历史记录摘要（另一主机与已合并 PR）

- **另一主机（`juliya`）PR13 五角色 Pi 终审与主线整合（已完成记录）**：
  - 现场位于 `/Users/juliya/.codex/worktrees/pr13-runtime-main/crewOS`（分支 `codex/pr13-main-integration`；主目录 `/Users/juliya/crewOS` 留有旧 PR17 分支与未完成合并，勿在该主目录测试）。8 处主线冲突已解决，回归 `342/342`。
  - 五个 Pi 角色、两道人审、Docker `10/10`、审计 PASS、Chrome 报名/防重/12 人上限/持久化及飞书交付均已实测；终审文档返工触发 `PI_TIME_LIMIT` 后，经供应商三段回执核对补记 `$0.00311360` 并从真实飞书原话题重试批准，最终 `done / done`，v2 / revision 25，5 个 Pi 完成书签，累计记账 `$0.08815390`，执行/预览租约与未闭合尝试均为 `0`，`quick_check=ok`。
  - 该主机私有备份与回执存 `data/handoff/pr13-2026-12-02/`（含 `provider-receipts/`、`final/receipt.json`、`final/README.md`）及 `data/pr13-pi-live.sqlite` 等；该主机候选已退出，但**该主机常驻 Bot 的恢复、服务状态与主库计数须在该主机本地执行核对**，本轮不能宣称已恢复。未解根因参考：候选长连接曾间断收不到帧（重启恢复）、Pi 请求超时供应商侧原因均未确认。详情见[PR13 主线整合与现场记录](pr13-main-integration-2026-12-02.md)。
- **已合并前置 PR 摘要**：
  - [PR17](https://github.com/pengcong2020520/crewOS/pull/17)（`bd973b4`）：W-06 本机只读双版本逐行 Diff 与真实飞书文档修订，见[验收记录](../archive/acceptance/2026-11-30-web-artifact-revisions-live.md)。
  - [PR16](https://github.com/pengcong2020520/crewOS/pull/16)（`158da64`）：飞书终审批准后独立账户 rootless 预览网关自动拉起预览容器（P-0003 Lima 客机全链路实测，团队包升至 0.2.3；预览部署仅限 Linux daemon 主机或同一 Linux VM，测试客机已删；业务服务与网关共用默认 `data/crewos.sqlite`），见[预览验收记录](preview-feishu-live-acceptance-2026-12-01.md)与[环境与拓扑](preview-feishu-live-acceptance-2026-12-01.md#环境与拓扑)。另注：`2026-12-01` 历史记录曾记载当时常驻目录未部署 PR17/PR16 且 LaunchAgent 重启遇 DNS 未就绪（`ENOTFOUND open.feishu.cn`）后由 `launchd` 拉起恢复。

## 5. 未完成事项与门禁

| 事项 | 现状 | 门禁与约束 |
| --- | --- | --- |
| [#13 · Pi / ACP / OpenClaw 适配器](https://github.com/pengcong2020520/crewOS/pull/13) | Open / Draft；Pi 五角色（另一主机）与本机急停/核账已完成；ACP 离线初始化与单次真实 `echo` 已过；Gateway 会话与运行器修复已推送，官方 SDK 双容器文件隔离/无网已过，远端零工具真实回声已通，预算估价来源已补持久化，模型工具与飞书链继续施工 | 已完成 Pi 项目不重跑；ACP/Gateway 工具循环、活动 cancel/模型/计费、OS 隔离、飞书全链及生产常驻仍有独立门禁（含 `ACP_ONLINE_SANDBOX_UNVERIFIED`） |
| 跨运行时费用未知账本 | Messages 请求账本与两角色真实飞书正向回归已过，Pi 保持兼容。ACP broker 尚未桥接项目，Gateway unknown 尚缺恢复入口 | ACP 接线须采用共同契约；Gateway 恢复需按 session/requestKey 记录已入总账的幂等凭据，不把 metering_final 再全额加费；未知无 ACK 不能改 idle 后重派 |
| 飞书偶发无响应 | Messages 现场有首次卡片点击、话题预算两处未定位断点；SDK 默认跨话题合批风险已由真实锁定 SDK 离线反例证明，双通道候选已禁合批并补安全诊断 | 保留 SDK 串行/去重；未改 ACK 时机或卡片去重键。需恢复电脑控制工具后做新命令/新关口真实 UI 重测，不能重跑已完项目 |
| 团队包快照绝对路径 | `crew_packs.storage_dir` 存绝对路径，跨根或换主机恢复报 `PACK_STORAGE_PATH_INVALID`，连 `/stop` 都不能执行 | 独立小 PR：改为相对路径或按包 ID 与哈希推导，并验证跨根恢复 |
| 预算暂停提示 | 回帖只说“用 `/budget` 查看”，未给出 `/budget raise … restart` 用法 | 独立小 PR，飞书实测提示文本 |
| 沙箱挂载检测 | 工作区不在 Docker 可见路径时，研发测试只报找不到文件 | 加固项 `SANDBOX_SOURCE_NOT_MOUNTED` |
| 常驻 Docker 环境 | 默认 Colima 的 Docker 卷实测 100% 满；独立 crewos-pr13 测试 VM 已停、任务容器已回收 | 常驻构建测试前修复专属 Docker 环境；不清理其他项目的镜像、容器或卷 |
| 其他未验收 | 物理 Linux 主机与跨主机备份恢复、管理员热修发布与续跑（只到“批准待发布”）、生产 Web 授权、跨机器签名信任 | 见[模块索引](../modules/README.md) |

> 上述两个独立小 PR 尚未排入当前 PR13 施工范围；当前继续收尾适配器及其基础账本。

## 6. 接续起点

1. **读齐规范与核对远端状态**：依次阅读 [README](../../README.md)、本页、[模块索引](../modules/README.md)（重点核对 `module 04` 与 `module 12`）、[AGENTS.md](../../AGENTS.md) 与[配置参考](../reference/configuration.md)。进入本机工作树 `/Users/cleverless/.codex/worktrees/pr13-live-resume/crewOS`（分支 `codex/pr13-live-resume`），执行 `git fetch origin`，核对 `origin/main` 与 PR13 远端 HEAD、CI 检查、Draft 状态及本地未提交候选 diff。
2. **确认本机常驻基线**：运行 `npm run service:status` 与 `npm run admin:service:status` 确认双 Bot 正常在线；另做只读 SQL 核对主库保持 `done 4 / stopped 6 / waiting_gate 4`、`channels 1`、`lease 0`、`quick_check=ok`。先只读核对，不删除、覆盖或重跑本机 `data/pr13-resume-live.sqlite`、`data/live-resume/provider-receipts`、`data/acp-live-preflight` 及另一主机已完结项目。
3. **推进 Gateway / ACP 收尾**：Messages 真实正向回归与 Luna Code Mode 离线夹具已完成，不重复收费重跑。下一步把 ACP 父进程 broker 与项目 attempt/request/receipt 共同契约桥接，仍不启生产；当前 echo broker 强制 `tool_choice:none`，不能直接冒充工具模式。Gateway 单独补费用 unknown 的显式、幂等恢复，再验模型文件工具与活动取消。当前电脑控制工具不可用，恢复后先复测双 Bot 逐条配置与两处交互断点，再做 ACP/Gateway 的隔离飞书全链。每段更新模块、执行回归并推 PR 检查；需占用唯一业务连接时先停后恢复本机主业务服务并复核主库。主目录升级前须完成验收、新备份与回滚准备；服务器排障继续暂停。
4. **独立新开发规则**：若开展与 PR13 无关的独立开发，须从 `origin/main` 新建工作树，勿复用已合并且落后的 `preview-compose-isolation` 与 `web-artifact-revisions`。
