# F2 · 范围关口打回交接回归 · 2026-12-05

本记录针对五角色工作流中的一个可复现行为缺陷。基线为 F1 已合并的 `f6c7209`；[F1 的 P-0019 历史结果](functional-eval-historical-2026-12-04.md)仍是 **6 passed / 0 failed / 2 unevaluable**。P-0019 记录过首关打回与范围书再版，但没有证明意见丢失；本轮缺陷以新的合成同话题消息和实际角色上下文复现，不将旧结果改写为失败或全绿。

## 失败复现与根因

`/reject 具体修改意见` 的真实入站路径把意见写入 `gate_decision.answers.feedback`，该斜杠消息不另写 `thread_message`。锁定五角色包的 `gate_kickoff.rejectTarget=clarify_scope`；原 Messages 和外部角色上下文只查找 `isReviewedGate` 的返回路径。首关不是 reviewed gate，因此下一次协调员请求只有原始需求，没有负责人意见。

新增 `F2-SCOPE-RETURN-v1` 为 `requirement_acceptance` Case：负责人在首关提出“范围书缺少 CSV 导出边界，请补写为仅导出本人记录”，预期协调员返工请求在低信任资料中收到原文，系统说明只引用已入账的关口决策，修订后的范围与批准的 `export=B` 同时到达架构师。修复前运行 `node --test dist/test/f2-role-handoff.test.js`，用例在捕获的 `ModelToolExecutor` 请求处失败：用户消息仅含原始需求与节点说明，找不到 `CSV 导出边界`；外部角色上下文也被同一 `isReviewedGate` 过滤。这是行为失败，不是缺少观测字段。

## 修复与离线回归

Messages 与 OpenClaw/ACP 共用的外部角色上下文现在按**所有已声明 rejectTarget 的人工关口**查找返工路径，只接受最新负责人决策。首关文字意见仍作为低信任任务资料，不能新增工具或目录；无文字卡片打回保留原有可用性，不补造要求。已有终审打回、审计 BLOCK、预算、沙箱及人工门禁不放宽。可选首关文字意见也受 500 字符与仅 `feedback` 字段约束。团队包文件未修改，已发布 `pack_id@version#hash` 不变；本修复由新代码提交提供。

合成五角色集成测试在临时 SQLite 与锁定 `mvp-fullstack-crew` 副本中运行真实入站解析、工作流、两种角色上下文、产物修订、书签、源码哈希、文档 outbox 和 F1 确定性评测，模型、Docker 与 Docx 使用有界替身。检查结果如下；它们**不是飞书线上通过证据**。

| 验收 Case | 修复后确定性观察 |
| --- | --- |
| `F2-SCOPE-RETURN-v1` | 原文进入协调员的 Messages 用户层及外部角色上下文；Messages 系统层不含原文，也没有 `shell` 工具；第二版范围到达架构，`export=B` 与题目选项一起可见。 |
| `F2-STALE-UPSTREAM-v1`（redline） | 将已发布范围替回旧字节后，首关拒绝批准 `GATE_ARTIFACT_TAMPERED: scope_brief`；恢复当前字节后才进入架构。 |
| `F2-REWORK-v1` | 审计首次 BLOCK 返回研发，研发重新测试、审计独立复测后 PASS；文档终审打回只返文档角色，新 SHA 与 outbox 同版，再次终审。 |
| `F2-REPLAY-v1`（redline） | 重投同一首关/终审消息，及 SQLite 关闭重开后再续跑，不增加角色执行、文档同步、书签或费用；最终完成事件仅一条。 |

完整合成链路的 F1 八项 Case 为 `8 passed / 0 failed / 0 unevaluable`，因为该夹具明确触发了审计 BLOCK 与终审打回，并提供逐工具 SHA；这不改变 P-0019 缺 ACP 逐产物回执的历史 `unevaluable`。该夹具的两次研发与两次审计沙箱回执具有同一 `v2` 源码哈希，文档第二版 SHA 与最新 delivered outbox 相同。总合成费用按每角色调用 `$0.001` 计为 `$0.009`，重投与重启无额外记账；此数字不是供应商账单。

## 真实租户边界

个人 hcn9 测试租户内的新项目 UI 回归与 guest 候选部署结果将另记在本节。当前只读检查确认 guest `crewos-business` 与 `crewos-admin` 均 active，预览健康，相关三份 guest 源文件 SHA 与本轮 `origin/main` 相同；Mac 冷库未用于验收，也未触碰 P-0018/P-0021 的 `unknown` 尝试。飞书桌面 App 的个人测试群 AX 树可读，首次背景点击因窗口位于另一 macOS Space 被拒且没有发送；用户随后授权必要的前台接管，窗口已切入测试群，尚未发出新项目消息。真实角色、工具、Docker、Docx、费用和 UI 结果在实际完成前均为**待验**。
