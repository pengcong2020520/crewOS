# 2026-12-02 · Messages 请求账本真实飞书回归

- **本次真实回归对象**：Messages 运行时持久 `attempt` / `request intent` 账本在真实飞书通道下的两角色端到端闭环（仅文档产出，不涉及应用开发、Docker 测试或 Docx 同步，不可冒充前述全链）。
- **已确认通过**：隔离两角色文档链路正常完成（`done/done`），10 次真实模型请求与 10 条费用回执精确 1:1 闭合，`unknown=0`、`contractError=0`、`lease=0`，`quick_check ok`，累计费用与回执合计一致；主库基线零污染。

## 环境与已知代码基线

- **离线与 CI 基线**：本次现场开始前的完整回归 `430/430` 通过，`check` 与 `diffcheck` 均通过；HEAD `e4b04de` 五项 GitHub CI/CD 检查全绿。
- **实测环境隔离**：
  - 使用从 `mvp-brief-spec-crew` 复制的私有两角色 pack（`coordinator` 与 `spec-architect`，均使用 `messages-tool-use`）。
  - 独立数据库：`data/pr13-messages-ledger-live.sqlite`。
  - 预算与运行限额：项目预算 `0.10`，step 预算 `0.04`，每节点限额 `8` 轮 / `18` tools / `120s` / `0.04`。
  - 飞书连接切换：因同一业务 App 保持唯一连接约束，先停止本机主业务服务再启动候选实例；管理员服务连续保持运行。

## 真实飞书回归与核账

> 用户已授权 Agent 自行操作已登录的飞书客户端（无需用户逐条发送测试话术）；本轮由 Agent 通过 computer use 在隔离群主屏发起，仅使用虚构资料。

### 时间线

以下时间均为北京时间。

- **19:31**：在隔离群主屏通过 `/new` 提交仅含虚构资料的 15 分钟内部演示文档需求；任务入库并在原话题返回回执，真实模型加载 Skill 并生成范围定义与澄清题 JSON。
- **19:32**：原话题展示带「苏明」前缀与头像的审批卡。
- **首次点击审批卡（异常点 1）**：未观察到流程推进，数据库无 gate 决定记录。
- **19:35**：话题内发送普通命令 `/status` 正常回帖；第二次点击同一审批卡后，原卡片状态更新为已确认并回帖至原话题，架构角色（`spec-architect`）继续执行。
- **19:36**：两角色达到 `done/done`，产出 3 份产物与 2 个 checkpoint（`clarify_scope` 与 `design_contract`）。
- **19:37（异常点 2）**：话题内发送普通 `/budget` 命令，未观察到 SDK 入站 trace 或回帖。
- **19:40**：在群主屏发送 `/budget P-0001`，正常回帖：`0.0046/0.10`、step `0.04`、2 次节点执行、输入 `13783` / 输出 `5210`，无待核账提示。

### 核账

- 真实模型请求数：`10`，对应费用回执数：`10`（1:1 匹配）。
- `attempt` 状态：`2` 个 `attempt` 均已 `closed`。
- 异常计数：`unknown = 0`，`contractError = 0`，`lease = 0`。
- 完整性检查：`quick_check` 结果 `ok`。
- 金额核对：累计金额 `0.00463994` 与回执明细合计（receipts sum）完全一致，并与 `/budget P-0001` 展示一致。

## 两处未定位断点

- **首次审批卡点击无推进**：首次点击后数据库未写入 gate 决定，第二次点击才更新确认。
- **话题内 `/budget` 无响应**：19:37 在话题内发送 `/budget` 未见 SDK 入站 trace 或回帖（群主屏 `/budget P-0001` 正常）。
- **初步线索边界**：后续只读排查 SDK 时发现存在默认 debounce、提前 ACK、card dedupe 等潜在风险，但**尚不能认定其为本次断点根因**，严禁在后续文档或汇报中将上述两点写成已修复。

## 服务恢复与备份

- **服务状态**：候选实例已优雅退出，主业务 LaunchAgent 已恢复，管理员服务持续 `running`；现有生产/原部署仍停留在 `c2a2e1b`，未切分支、未升级。
- **主库基线复核**：主数据库保持 `done 4 / stopped 6 / waiting_gate 4`、`channels 1 / lease 0`，与实测前完全一致。
- **私有备份与提交边界**：
  - 备份位置：`data/live-resume/messages-final/snapshot.sqlite` 与 `receipt.json`（文件权限 `0600`，目录权限 `0700`）。
  - 候选库、私有 pack 及 `.env.messages-ledger.local` 均不提交至仓库；不得重跑已完成项目。

## 相关记录

- [08-durable-workflow.md](../../modules/08-durable-workflow.md)
- [10-feishu-channel.md](../../modules/10-feishu-channel.md)
- [current-handoff.md](../../implementation/current-handoff.md)
- [Pi 急停、核账与常驻恢复](2026-12-02-pi-stop-resident-resume.md)
- [Gateway 控制面、隔离与零工具回声](2026-12-02-gateway-zero-model-preflight.md)
- [ACP 受限原生回声](2026-12-02-acp-broker-native-echo.md)
