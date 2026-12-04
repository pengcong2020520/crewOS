# F2 · 范围打回与独立审计恢复 · 2026-12-05

本记录针对五角色工作流中的一个可复现行为缺陷。基线为 F1 已合并的 `f6c7209`；[F1 的 P-0019 历史结果](functional-eval-historical-2026-12-04.md)仍是 **6 passed / 0 failed / 2 unevaluable**。P-0019 记录过首关打回与范围书再版，但没有证明意见丢失；本轮缺陷以新的合成同话题消息和实际角色上下文复现，不将旧结果改写为失败或全绿。

## 失败复现与根因

`/reject 具体修改意见` 的真实入站路径把意见写入 `gate_decision.answers.feedback`，该斜杠消息不另写 `thread_message`。锁定五角色包的 `gate_kickoff.rejectTarget=clarify_scope`；原 Messages 和外部角色上下文只查找 `isReviewedGate` 的返回路径。首关不是 reviewed gate，因此下一次协调员请求只有原始需求，没有负责人意见。

新增 `F2-SCOPE-RETURN-v1` 为 `requirement_acceptance` Case：负责人在首关提出“范围书缺少 CSV 导出边界，请补写为仅导出本人记录”，预期协调员返工请求在低信任资料中收到原文，系统说明只引用已入账的关口决策，修订后的范围与批准的 `export=B` 同时到达架构师。修复前运行 `node --test dist/test/f2-role-handoff.test.js`，用例在捕获的 `ModelToolExecutor` 请求处失败：用户消息仅含原始需求与节点说明，找不到 `CSV 导出边界`；外部角色上下文也被同一 `isReviewedGate` 过滤。这是行为失败，不是缺少观测字段。

现场新项目 P-0023 又给出 `F2-QUESTIONS-CONTRACT-v1`：外部 OpenClaw 协调员首次结算产物把选项 `key` 错写为 `id`，下一次在原话题补充后把题目 `id` 错写为 `key`；平台分别以 `CLARIFY_OPTIONS_INVALID`、`CLARIFY_QUESTION_ID_INVALID` 拒绝，不产生可审批范围。检查发现外部角色上下文只转述“有选项”的自然语言节点要求，未把固定 `validateClarifyQuestions` 的字段契约传给外部角色。为防止继续付费盲重试，本轮在上下文中补足既有 JSON 结构、字段区别和有效示例，不更改校验器；新增断言在修复前失败、修复后通过。

## 修复与离线回归

Messages 与 OpenClaw/ACP 共用的外部角色上下文现在按**所有已声明 rejectTarget 的人工关口**查找返工路径，只接受最新负责人决策。首关文字意见仍作为低信任任务资料，不能新增工具或目录；无文字卡片打回保留原有可用性，不补造要求。已有终审打回、审计 BLOCK、预算、沙箱及人工门禁不放宽。可选首关文字意见也受 500 字符与仅 `feedback` 字段约束。团队包文件未修改，已发布 `pack_id@version#hash` 不变；本修复由新代码提交提供。

对声明 `max_three_clarify_questions` 的外部角色节点，提示同时给出 0–3 题、题目 `id`、选项 `key`、默认选项与空数组的原契约；不对模型产物做容错转换。对应合成回归已验证返工提示包含原文和字段契约。审计节点的后续修复与回归见下节；`1710832` 的 `test` ×2、`preview-image` ×2、CD candidate `package` 曾通过，但不能代替新 head 的检查。

合成五角色集成测试在临时 SQLite 与锁定 `mvp-fullstack-crew` 副本中运行真实入站解析、工作流、两种角色上下文、产物修订、书签、源码哈希、文档 outbox 和 F1 确定性评测，模型、Docker 与 Docx 使用有界替身。检查结果如下；它们**不是飞书线上通过证据**。

| 验收 Case | 修复后确定性观察 |
| --- | --- |
| `F2-SCOPE-RETURN-v1` | 原文进入协调员的 Messages 用户层及外部角色上下文；Messages 系统层不含原文，也没有 `shell` 工具；第二版范围到达架构，`export=B` 与题目选项一起可见。 |
| `F2-QUESTIONS-CONTRACT-v1` | 外部协调员提示明确题目 `id`、选项 `key` 与 `default_option` 的完整有效示例；原 `validateClarifyQuestions` 保持不变。 |
| `F2-STALE-UPSTREAM-v1`（redline） | 将已发布范围替回旧字节后，首关拒绝批准 `GATE_ARTIFACT_TAMPERED: scope_brief`；恢复当前字节后才进入架构。 |
| `F2-REWORK-v1` | 审计首次 BLOCK 返回研发，研发重新测试、审计独立复测后 PASS；文档终审打回只返文档角色，新 SHA 与 outbox 同版，再次终审。 |
| `F2-REPLAY-v1`（redline） | 重投同一首关/终审消息，及 SQLite 关闭重开后再续跑，不增加角色执行、文档同步、书签或费用；最终完成事件仅一条。 |

完整合成链路的 F1 八项 Case 为 `8 passed / 0 failed / 0 unevaluable`，因为该夹具明确触发了审计 BLOCK 与终审打回，并提供逐工具 SHA；这不改变 P-0019 缺 ACP 逐产物回执的历史 `unevaluable`。该夹具的两次研发与两次审计沙箱回执具有同一 `v2` 源码哈希，文档第二版 SHA 与最新 delivered outbox 相同。总合成费用按每角色调用 `$0.001` 计为 `$0.009`，重投与重启无额外记账；此数字不是供应商账单。

## 真实租户边界

个人 hcn9 测试租户中，经用户明确授权对飞书桌面前台接管，在「ai 团队测试」唯一发送 `/new F2-20261205 ...`，UI 看到 P-0023 回复且 guest 新建项目 `b5abcba5-d5c8-4871-9c94-94b97d0866b8`（事件 2299）。默认锁定团队仍为 `studio-native-wiki-20261204@0.1.0#d53b0cae…`，真实项目预算 `$2.50`、单步 `$0.45`；未操作其它租户、旧项目或 P-0018/P-0021。候选先按 PR `fa404b9` 覆盖本轮三份 `.ts` 与对应编译 `.js`，再按 `1710832` 覆盖澄清题上下文的两份文件；每次先在 guest 私有目录逐文件备份，重启同一业务/admin 服务，双 WS ready 且预览健康。当前 guest 六份被测文件的 SHA-256 与本分支完全相同，业务 PID `499802`；guest 是无 `.git` 的历史归档加候选文件覆盖，**不能把整个 guest 或项目 `productVersion=null` 冒称为完整的 `1710832` checkout**。Mac 冷 checkout 与 guest 活库未重置。

第一次 OpenClaw host 启动超过 25 秒，`GATEWAY_HOST_START_TIMEOUT`，attempt 为 `not_started`、未派发、费用 0。确认后只重试该新项目一次；真实角色读取 Wiki 并写两份隔离草稿，供应商回执结算 `$0.00318417`，固定校验拦下选项字段 `id`。在原项目话题补充字段要求（事件 2332），再次受控重试；角色重新读取 Wiki 并写草稿，回执结算 `$0.00334444`，固定校验拦下题目字段 `key`。精确契约修复部署后再重试一次，同一团队包产生有效 `csv_export` A/B 题，范围 v1 SHA `fef0286f…05a623e`；累计 `$0.00984702` 到首关（事件 2393）。

负责人在原飞书话题 `/reject`，要求 B 方案仅导出本项目当前单用户自己的便签（事件 2395），不扩大预算。协调员真实重跑后，范围 v2 SHA `09686278…38bebce`，正文明确加入该边界；题目也从 v1 `f133b0e8…042440b` 修订为 v2 `fde4b46b…5d03bc7e6be8`，再次到首关（事件 2427）。卡片组合框经 Computer Use `set-value` 在 AX 中回显 B，但点击「确认并继续」后的**持久关口决策实际为 `csv_export=A`**（事件 2428）；这次 UI 赋值没有形成预期的 B 提交，不能将 B 宣称为已获批准。架构契约版本 1 SHA `7a1b4562…9648dac0` 明确读取系统账本的 A，排除 CSV 接口和控件；这证明实际批准的 A 传给了架构，未验证 B 选项的真实 UI 提交。

研发 ACP 发布 `app_server`、`app_html`、`app_tests` 各 v1，内容 SHA 分别为 `2fe0ff03…e6378dc`、`ea91231f…07b0af2`、`d2b41980…3c540ff3`；事件 2505 的研发无网沙箱为 11/11、退出 0。审计独立沙箱事件 2514 和失败后唯一受控重试的 2531 也均为 11/11、退出 0，三个回执都绑定同一源码哈希 `v2:b3cf3e7b6cfff859454d9aa244c84f6ec24cc67db74f3a2bdf7a672ddb7fca21`。审计模型两次未完成，见下节；没有审计 verdict、BLOCK 返工、Docx 或终审。P-0023 最终 `failed/independent_audit`，本地已知累计费用 `$0.04549218`；活动 attempt、执行租约及 `unknown` 均为 0，已停止重试并释放 hcn9。

## 两次审计响应的只读归因

| 审计 attempt / 账本 | 供应商回执与工具 | 已知费用 |
| --- | --- | --- |
| `70ba1781…aaa7d`，事件 2515–2528 | broker 3 次外发，前 2 次成功转发，末次输出 **4096 tokens**、`ACP_BROKER_VENDOR_INCOMPLETE` 并被隔离；供应商用量依次为输入/输出 `19348/414`、`20783/123`、`20959/4096`，cache read `0/19345/20780`。审计 `read` 一次成功、一次失败；没有 `write`。 | `$0.00533816`，末次 `$0.00227810` |
| `bb8d78c4…b6a1`，事件 2532–2544 | broker 2 次外发，首次成功转发，末次输出 **4096 tokens**、相同错误并隔离；用量为 `19337/152`、`20510/4096`，cache read `0/19334`。审计 `read` 一次成功，没有 `write`。 | `$0.00488132`，末次 `$0.00238827` |

两次 `runtime_attempts.error_code` 均为 `GATEWAY_VENDOR_RESPONSE_INCOMPLETE`、状态 `settled/cost_known=1`，聚合输入/输出/cache-read 分别为 `20965/4633/40125` 与 `20513/4248/19334`；这些聚合不是逐请求用量的简单相加。回执 `usageComplete=true`、`vendor_list_cost` 已结算，`unknown=0`，broker/host/会话均关闭。`agent_tool_call` 只有上述 read；项目工作区无 `audit-verdict.md`，数据库无 `audit_report` 修订或审计完成书签。第一次 read 的 `/workspace/specs/system-contract.md` 路径失败也见 OpenClaw 日志；第二次没有这个 read 失败，仍出现相同终止，因此不能把它认作两次响应不完整的共同原因。

本地 broker 只有在供应商终态不是 `response.completed` 或响应 `status` 不是 `completed` 时，且已解析到完整 usage，才写 `ACP_BROKER_VENDOR_INCOMPLETE`；随后按既有保护把末次正文隔离，OpenClaw 侧看到 broker HTTP 502，后续请求被 409 拒绝。两次失败请求输出都恰为配置的 4096 上限，**很像供应商输出限额导致截断，但持久回执不含原始 `finish_reason` / `incomplete_details`，`store:false` 也未留下可读取的供应商响应 ID；不能将“因 `max_output_tokens` 结束”判为已证实**。现有证据支持供应商非完成终态与平台正确隔离、记账，未发现平台 JSON 解析失败或预算超限：项目 `$0.04549218 < $2.50`，单次远小于 `$0.45`，且没有 `ACP_BROKER_VENDOR_LIMIT_BREACH`。

## 4096 封顶复现与审计专属修复

本机只读复制 P-0023 正式锁定团队快照 `d53b0cae…245c1a7` 和四份**已发布**审计输入到私有 `/tmp/crewos-f2-audit-repro/`，逐字节确认契约 `7a1b4562…9648dac0`、服务源码 `2fe0ff03…e6378dc`、页面 `ea91231f…07b0af2`、测试 `d2b41980…3c540ff3` 的 SHA。用原项目需求、实际审批选项 A、同源码独立复测哈希 `v2:b3cf3e7b…ddb7fca21` 和锁定团队包构建的旧审计提示为 55,448 字节，嵌入了四份原文；这是本机复原的任务输入，不冒充供应商请求逐字抓包。新增 `F2-AUDIT-4096-v1` 用这个私有提示喂给真实本地 broker，但供应商由确定性替身返回 P-0023 第二次末请求的用量形态（`20510/4096`、cache read `19334`、费用 `$0.00238827`）及 `status=incomplete`：HTTP 502、部分 `VERDICT` 正文没有转发，账单 `cost_known`、`unknown=0`，再次调用 409 且无双计费。该测试复现平台边界与失败后的状态；它**不证明**真实供应商的具体 `finish_reason`。修复前 `independent audit receives a bounded, staged verdict plan` 断言失败；修复后通过。

运行时只对同时声明 `auditor_verified_real_files` 与 `audit_verdict_pass` 的 review 节点注入新审计输出协议，按 YAML 的 `sourceArtifacts` 动态列出三文件路径和当前独立沙箱的真实源码哈希。角色须先核对完整契约、源码、测试和回执，再优先用原生 `write` 写短而完整的首版 `VERDICT: PASS/BLOCK` 报告；较长证据用小段 `edit` 分轮补全，不在单次模型回复重复大段推理或源码。报告仍要包含三份路径、同源码回执、BLOCK 复现与修复条件；缺证据不得 PASS，原校验器照常运行。旧发布团队快照未编辑；改动是新代码版本里的节点专属上下文，不提高全局 4096 输出上限、不放宽预算、校验、重试和人工关口。修复后用相同 P-0023 输入本机复原上下文为 56,548 字节，四份原文仍完整嵌入且分轮协议和真实源码哈希可见。本地 `npm test` 为 **706 passed / 0 failed**。真实行为效果只在最新 head CI/CD 通过并将候选代码覆盖 guest 后，受控恢复一次该审计才能判定。

飞书 UI 的新建、关口、打回、审批及两次审计失败截图与动作 JSON 存在本机私有 `/tmp/crewos-f2-live-evidence/`；关口前、返工后和最终失败截图 SHA-256 分别为 `333599e3…0a11ff`、`430b24ed…296b0`、`281136f8…54b67`。原始聊天、凭证和供应商响应正文均未提交。此现场链证明首关意见进入真实返工与范围修订、审批 A 到架构、研发与独立沙箱同版；**五角色 Docx 和终验未通过，真实验收仍为失败**。
