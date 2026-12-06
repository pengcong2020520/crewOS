# F2 · 范围打回与独立审计恢复 · 2026-12-05

本记录针对五角色工作流中的一个可复现行为缺陷。基线为 F1 已合并的 `f6c7209`；[F1 的 P-0019 历史结果](../../implementation/functional-eval-historical-2026-12-04.md)仍是 **6 passed / 0 failed / 2 unevaluable**。P-0019 记录过首关打回与范围书再版，但没有证明意见丢失；本轮缺陷以新的合成同话题消息和实际角色上下文复现，不将旧结果改写为失败或全绿。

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

个人 hcn9 测试租户中，经用户明确授权对飞书桌面前台接管，在「ai 团队测试」唯一发送 `/new F2-20261205 ...`，UI 看到 P-0023 回复且 guest 新建项目 `b5abcba5-d5c8-4871-9c94-94b97d0866b8`（事件 2299）。默认锁定团队仍为 `studio-native-wiki-20261204@0.1.0#d53b0cae…`，真实项目预算 `$2.50`、单步 `$0.45`；未操作其它租户、旧项目或 P-0018/P-0021。候选先按 PR `fa404b9` 覆盖本轮三份 `.ts` 与对应编译 `.js`，再按 `1710832` 覆盖澄清题上下文的两份文件；每次先在 guest 私有目录逐文件备份，重启同一业务/admin 服务，双 WS ready 且预览健康。当时 guest 六份被测文件的 SHA-256 与 `1710832` 相同，业务 PID `499802`；guest 是无 `.git` 的历史归档加候选文件覆盖，**不能把整个 guest 或项目 `productVersion=null` 冒称为完整的 `1710832` checkout**。Mac 冷 checkout 与 guest 活库未重置。

第一次 OpenClaw host 启动超过 25 秒，`GATEWAY_HOST_START_TIMEOUT`，attempt 为 `not_started`、未派发、费用 0。确认后只重试该新项目一次；真实角色读取 Wiki 并写两份隔离草稿，供应商回执结算 `$0.00318417`，固定校验拦下选项字段 `id`。在原项目话题补充字段要求（事件 2332），再次受控重试；角色重新读取 Wiki 并写草稿，回执结算 `$0.00334444`，固定校验拦下题目字段 `key`。精确契约修复部署后再重试一次，同一团队包产生有效 `csv_export` A/B 题，范围 v1 SHA `fef0286f…05a623e`；累计 `$0.00984702` 到首关（事件 2393）。

负责人在原飞书话题 `/reject`，要求 B 方案仅导出本项目当前单用户自己的便签（事件 2395），不扩大预算。协调员真实重跑后，范围 v2 SHA `09686278…38bebce`，正文明确加入该边界；题目也从 v1 `f133b0e8…042440b` 修订为 v2 `fde4b46b…5d03bc7e6be8`，再次到首关（事件 2427）。卡片组合框经 Computer Use `set-value` 在 AX 中回显 B，但点击「确认并继续」后的**持久关口决策实际为 `csv_export=A`**（事件 2428）；这次 UI 赋值没有形成预期的 B 提交，不能将 B 宣称为已获批准。架构契约版本 1 SHA `7a1b4562…9648dac0` 明确读取系统账本的 A，排除 CSV 接口和控件；这证明实际批准的 A 传给了架构，未验证 B 选项的真实 UI 提交。

研发 ACP 发布 `app_server`、`app_html`、`app_tests` 各 v1，内容 SHA 分别为 `2fe0ff03…e6378dc`、`ea91231f…07b0af2`、`d2b41980…3c540ff3`；事件 2505 的研发无网沙箱为 11/11、退出 0。审计独立沙箱事件 2514 和首次失败后受控重试的 2531 也均为 11/11、退出 0，三个回执都绑定同一源码哈希 `v2:b3cf3e7b6cfff859454d9aa244c84f6ec24cc67db74f3a2bdf7a672ddb7fca21`。审计模型当时两次未完成，见下节；截至新审计输出修复前，没有审计 verdict、BLOCK 返工、Docx 或终审。首次现场窗口结束时 P-0023 为 `failed/independent_audit`、已知累计费用 `$0.04549218`，活动 attempt、执行租约及 `unknown` 均为 0。

## 两次审计响应的只读归因

| 审计 attempt / 账本 | 供应商回执与工具 | 已知费用 |
| --- | --- | --- |
| `70ba1781…aaa7d`，事件 2515–2528 | broker 3 次外发，前 2 次成功转发，末次输出 **4096 tokens**、`ACP_BROKER_VENDOR_INCOMPLETE` 并被隔离；供应商用量依次为输入/输出 `19348/414`、`20783/123`、`20959/4096`，cache read `0/19345/20780`。审计 `read` 一次成功、一次失败；没有 `write`。 | `$0.00533816`，末次 `$0.00227810` |
| `bb8d78c4…b6a1`，事件 2532–2544 | broker 2 次外发，首次成功转发，末次输出 **4096 tokens**、相同错误并隔离；用量为 `19337/152`、`20510/4096`，cache read `0/19334`。审计 `read` 一次成功，没有 `write`。 | `$0.00488132`，末次 `$0.00238827` |

两次 `runtime_attempts.error_code` 均为 `GATEWAY_VENDOR_RESPONSE_INCOMPLETE`、状态 `settled/cost_known=1`，聚合输入/输出/cache-read 分别为 `20965/4633/40125` 与 `20513/4248/19334`；这些聚合不是逐请求用量的简单相加。回执 `usageComplete=true`、`vendor_list_cost` 已结算，`unknown=0`，broker/host/会话均关闭。`agent_tool_call` 只有上述 read；项目工作区无 `audit-verdict.md`，数据库无 `audit_report` 修订或审计完成书签。第一次 read 的 `/workspace/specs/system-contract.md` 路径失败也见 OpenClaw 日志；第二次没有这个 read 失败，仍出现相同终止，因此不能把它认作两次响应不完整的共同原因。

本地 broker 只有在供应商终态不是 `response.completed` 或响应 `status` 不是 `completed` 时，且已解析到完整 usage，才写 `ACP_BROKER_VENDOR_INCOMPLETE`；随后按既有保护把末次正文隔离，OpenClaw 侧看到 broker HTTP 502，后续请求被 409 拒绝。两次失败请求输出都恰为配置的 4096 上限，**很像供应商输出限额导致截断，但持久回执不含原始 `finish_reason` / `incomplete_details`，`store:false` 也未留下可读取的供应商响应 ID；不能将“因 `max_output_tokens` 结束”判为已证实**。现有证据支持供应商非完成终态与平台正确隔离、记账，未发现平台 JSON 解析失败或预算超限：项目 `$0.04549218 < $2.50`，单次远小于 `$0.45`，且没有 `ACP_BROKER_VENDOR_LIMIT_BREACH`。

## 4096 封顶复现与审计专属修复

本机只读复制 P-0023 正式锁定团队快照 `d53b0cae…245c1a7` 和四份**已发布**审计输入到私有 `/tmp/crewos-f2-audit-repro/`，逐字节确认契约 `7a1b4562…9648dac0`、服务源码 `2fe0ff03…e6378dc`、页面 `ea91231f…07b0af2`、测试 `d2b41980…3c540ff3` 的 SHA。用原项目需求、实际审批选项 A、同源码独立复测哈希 `v2:b3cf3e7b…ddb7fca21` 和锁定团队包构建的旧审计提示为 55,448 字节，嵌入了四份原文；这是本机复原的任务输入，不冒充供应商请求逐字抓包。新增 `F2-AUDIT-4096-v1` 用这个私有提示喂给真实本地 broker，但供应商由确定性替身返回 P-0023 第二次末请求的用量形态（`20510/4096`、cache read `19334`、费用 `$0.00238827`）及 `status=incomplete`：HTTP 502、部分 `VERDICT` 正文没有转发，账单 `cost_known`、`unknown=0`，再次调用 409 且无双计费。该测试复现平台边界与失败后的状态；它**不证明**真实供应商的具体 `finish_reason`。修复前 `independent audit receives a bounded, staged verdict plan` 断言失败；修复后通过。

运行时只对同时声明 `auditor_verified_real_files` 与 `audit_verdict_pass` 的 review 节点注入新审计输出协议，按 YAML 的 `sourceArtifacts` 动态列出三文件路径和当前独立沙箱的真实源码哈希。角色须先核对完整契约、源码、测试和回执，再优先用原生 `write` 写短而完整的首版 `VERDICT: PASS/BLOCK` 报告；较长证据用小段 `edit` 分轮补全，不在单次模型回复重复大段推理或源码。报告仍要包含三份路径、同源码回执、BLOCK 复现与修复条件；缺证据不得 PASS，原校验器照常运行。旧发布团队快照未编辑；改动是新代码版本里的节点专属上下文，不提高全局 4096 输出上限、不放宽预算、校验、重试和人工关口。修复后用相同 P-0023 输入本机复原上下文为 56,548 字节，四份原文仍完整嵌入且分轮协议和真实源码哈希可见。`b150a56` 本地 `npm test` 为 **706 passed / 0 failed**，PR `test` ×2、`preview-image` ×2、CD candidate `package` 全绿；其真实行为结果见下节。

飞书 UI 的新建、关口、打回、审批及两次审计失败截图与动作 JSON 存在本机私有 `/tmp/crewos-f2-live-evidence/`；关口前、返工后和最终失败截图 SHA-256 分别为 `333599e3…0a11ff`、`430b24ed…296b0`、`281136f8…54b67`。原始聊天、凭证和供应商响应正文均未提交。此现场链证明首关意见进入真实返工与范围修订、审批 A 到架构、研发与独立沙箱同版；**五角色 Docx 和终验未通过，真实验收仍为失败**。

## `b150a56` 现场单次恢复与新增 BLOCK

PR `b150a56` 的五个 CI/CD candidate 检查全部通过后，仅把 `external-role-context.ts/js` 复制到 guest 正式代码路径，原文件先备份到私有目录；被测文件 SHA-256 分别为 `c07e1b1f…1932bd1`、`8bb0ac86…aa51281`，双飞书 WS ready，正式团队快照仍为 `d53b0cae…245c1a7`。Mac 解锁后，在同一 P-0023 飞书原话题仅发送一次 `/retry P-0023`：Computer Use 的 Return 为 `foreground`、原输入框清空，UI 显示一条新指令与 Bot “从失败节点 independent_audit 重试”；账本事件 2545 的唯一消息 ID `om_x100b7e02efcc44b4cf3473ce6b1178a`，`retry_command_received` 从 4 增至 5，事件 2546 创建唯一新 intent epoch。发送前项目 `failed/independent_audit`、$0.04549218、无运行中/unknown attempt 或租约；发送后审计独立沙箱 11/11、同一 `v2:b3cf3e7b…ddb7fca21`。UI 动作/截图留在本机私有目录；发送时截图 SHA-256 为 `4de01fd0…860329`。没有第二条手动重试。

| 自动链节点 | 真实结果与证据 | 已知新增费用 |
| --- | --- | ---: |
| 审计 1，attempt `fa2931bd…1772` | 4/4 供应商请求完成，`unknown=0`；原生 `read`、`write` 成功，正式审计 v1 `c380739a…e0297a`、4064 字节，以 `VERDICT: BLOCK` 指出显式 `body:null` 被接受和可解析的非法时间游标被接受。核原契约与源码后两项均成立；11/11 的沙箱未覆盖它们。事件 2567 自动打回研发。 | `$0.00586610` |
| 研发 1，attempt `7c1fa9bd…db42` | 修改 `app_server` v2 `5b8c252d…30ccea`、`app_tests` v2 `a13c9923…954627`，页面 v1 不变；研发与独立审计沙箱均 12/12、退出 0，源码集合哈希 `v2:3e9e0e97…89f4a9fe`。 | `$0.01052027` |
| 审计 2，attempt `6f50d046…ac0` | 5/5 供应商请求完成，审计 v2 `072b9b8d…d67ea62` 继续 `BLOCK`。其“存储失败用例只断言 500/错误码，未验证旧磁盘和内存状态”核对 v2 测试文件属实；其“缺 `read_file(scope=input)` 回执所以不能 PASS”是运行时接口错配，见下文。事件 2643 自动打回研发。 | `$0.00567046` |
| 研发 2，attempt `644bb95d…916f` | 增补 `app_tests` v3 `dc811cc7…ff4325`，服务源码仍 v2；研发与独立审计沙箱均 13/13、退出 0，源码集合哈希 `v2:3398cbf4…54a3e21`。 | `$0.00884886` |
| 审计 3，attempt `250d57ed…a4b3` | 4/4 供应商请求完成，审计 v3 `4bf14321…ced728` 再次 `BLOCK`。新指出 `validateStored()` 仅用 `endsWith('Z')`，会接受 `garbageZ`，与契约“损坏磁盘数据启动失败、UTC ISO-8601 时间”冲突，源码核对属实；还重复要求不存在的 `read_file(scope=input)` 回执。事件 2704 `AUDIT_RETRY_EXHAUSTED`，自动链停止。 | `$0.00556721` |

审计 2 的唯一原生 `read` 失败并不能证明正式输入没提供：OpenClaw 适配器只有 `read/write/edit/apply_patch`，明确告知 Wiki/上游/任务资料随消息提供；运行时没有平台 `read_file(scope=input)`。`buildExternalRoleContext` 已按每个 `dependsOnArtifacts` 的声明 ID 从本项目正式 `artifacts` 路径读取并内嵌四份完整正文；`auditor_verified_real_files` 实际校验最新独立沙箱回执哈希与正式三文件的 `v2` 哈希一致、审计正文逐一包含三路径，**不要求不存在的工具回执**。因此审计 2 的工具回执阻断项、审计 3 的 B2 均为错误打回；审计 2 的测试缺口与审计 3 的时间校验缺陷仍是真实 BLOCK，不能为去掉错误打回而宣称可以 PASS。审计 3 未提供用户需要的 Docx 或终审；该次自动链停止时项目为 `failed/independent_audit`、累计已知 `$0.08196508`（该次 +`$0.03647290`，低于 `$2.50` 总/`$0.45` 单步），新增五个模型 attempt 全部 `settled/cost_known=1`，无活动/unknown 或执行租约。没有修改活库、旧正式包或 Mac 冷 checkout，也没有自动追加人工重试。

新增 `F2-AUDIT-PROVENANCE-v1` 以两份真实 BLOCK 为线索：审计专属上下文必须明确调度器提供完整上游正文、逐份正式文件 SHA、当前同源码独立沙箱回执是本运行时允许的证据，缺不存在的 `read_file` 回执本身不能阻断；真实契约/源码/测试缺陷仍须 BLOCK。修复前测试分别失败于缺少允许证据说明，以及 stale `audit_sandbox_test.sourceHash` 仍可进入模型请求；修复后重算内嵌源码集合 `v2` 哈希并与本节点回执匹配，错版在供应商请求前拒绝。旧正式团队包、`auditor_verified_real_files`、预算和人工门禁不改。`a83adee` 的本地 `npm test` 为 **708 passed / 0 failed**，PR 的 `test` ×2、`preview-image` ×2 与 CD candidate `package` 均通过，然后才做以下一次现场恢复。

## `a83adee` 现场单次恢复与最终边界

先将 guest 中的旧 `external-role-context.ts/js` 逐份备份到私有 `/home/cleverless.guest/crewos-f2-backup-a83adee/`，旧 SHA-256 分别为 `c07e1b1f…1932bd1`、`8bb0ac86…aa51281`。仅把 PR `a83adee629194622ee09af2958a0c7700c31440a` 的对应 TS/编译 JS 覆盖正式路径，新 SHA-256 分别为 `63bffb9f…752fec`、`ab65264b…b24`；业务与管理服务重新启动，PID `1259054`、`1259053`，均显示飞书 WS ready。guest 仍是历史归档加候选覆盖，不能称为完整 `a83adee` checkout。正式锁定团队快照仍为 `d53b0cae…245c1a7`，Mac 冷 checkout 和 guest 活库未重置。发送前只读核对 P-0023 为 `failed/independent_audit`、`AUDIT_RETRY_EXHAUSTED`、已知 `$0.08196508 / $2.50`、单步 `$0.45`，无活动/unknown attempt 或执行租约。

在个人 hcn9 的原飞书话题用 Orca Computer Use 输入并只发送一次 `/retry P-0023`，返回 `delivery=background`；动作本身未断言，但 UI 随后显示 09:50 的唯一新消息且输入框清空，guest 账本事件 2707 的唯一 `messageId=om_x100b7e02912704a0b3a79128b84e363`，项目按正式 `onFailRetry` 从 `independent_audit` 返回 `implement_app`。发送前、发送后及最终失败截图保存在本机私有 `/tmp/crewos-f2-live-evidence/`，SHA-256 依次为 `e225a2c2…14c8c`、`cb37d01c…8085f`、`e82c5e79…2d6d1`；UI 原始聊天和凭据不入库。

| 自动链节点 | 真实结果与证据 | 已知新增费用 |
| --- | --- | ---: |
| 研发 3，attempt `5f68d67b…b7e` | 修复审计 v3 指出的 `garbageZ` 缺陷，发布 `app_server` v3 `22212e5f…e9c23`、`app_tests` v4 `abbcac91…be6`；研发与独立审计沙箱同为 `v2:587e6b14…408f70`、14/14、退出 0。 | `$0.00919481` |
| 审计 4，attempt `d2135760…49a` | 发布 `audit_report` v4 `5e4262b1…e6ef2a`，明确 `VERDICT: BLOCK`：创建校验按 Unicode 码点，持久化 `validateStored` 却用 UTF-16 `.length`，61 个 emoji 标题可写入但重启拒绝；对照源码确认属实。报告逐份列正式输入 SHA 和同源码回执，没有再要求不存在的 `read_file(scope=input)` 回执。事件 2776 自动打回研发。 | `$0.00523466` |
| 研发 4，attempt `8046dda8…9925` | 发布 `app_server` v4 `0aac41a9…ba595`、`app_tests` v5 `a91e7f5f…576a`；研发与独立审计沙箱同为 `v2:e3f768bc…3c12`、16/16、退出 0，新增补充平面 Unicode 持久化和码点上限用例。页面仍为 v1 `ea91231f…07b0af2`。 | `$0.00691978` |
| 审计 5，attempt `8937e6a9…b870` | 原生 `read` 成功，未 `write`；broker 第 1 个供应商请求完成，第 2 个输出恰为 **4096 tokens** 并以 `ACP_BROKER_VENDOR_INCOMPLETE` 隔离正文，`withheldRequestOrdinals=[2]`，运行时以 `GATEWAY_VENDOR_RESPONSE_INCOMPLETE` 停止。第 2 请求 `22647/4096` 输入/输出、cache read `21521`，两请求费用均完整结算，`unknown=0`；没有审计 v5 或 PASS/BLOCK。原始供应商 `finish_reason` 仍未持久化，不能仅凭 4096 判定确切截断原因。 | `$0.00514532`，末请求 `$0.00240389` |

最终 P-0023 为 `failed/independent_audit`、错误 `RuntimeExecutionError: GATEWAY_VENDOR_RESPONSE_INCOMPLETE`、累计已知 `$0.10845965`（本次 +`$0.02649457`）；本项目 17 个模型 attempt 为 `settled/cost_known=1`，另有 1 个未派发的 `not_started/$0`，无运行中/unknown attempt 或执行租约。最新三文件 SHA 为服务 v4 `0aac41a9…ba595`、页面 v1 `ea91231f…07b0af2`、测试 v5 `a91e7f5f…576a`；正式审计报告停在 v4 BLOCK，没有 Docx、终审或五角色完整通过。审计 v4 不再以缺少 `read_file` 回执打回，并让真实 Unicode 缺陷进入声明返工；这是一条现场观察，不代表所有审计输入都已覆盖。第二次审计供应商响应不完整使整链验收仍失败。已按单次恢复约束停止、释放 hcn9 给 F3/F4，未再发付费请求、未改活库或已发布包。
