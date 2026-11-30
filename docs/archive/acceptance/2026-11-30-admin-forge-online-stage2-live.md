# PR15 · CrewForge 第 2 步飞书隔离群实测

日期：2026-11-30。代码：PR15 `c9da958`。环境：「AI 管理员助手」独立飞书应用与「CrewOS 管家隔离联调」普通群；候选从 PR15 worktree 启动，使用全新独立 SQLite。主业务 Bot 保持运行。所有消息通过已登录飞书客户端的 CUA 在隔离群发送，候选服务只接收该群与此前实测的管理员 `union_id`；凭据未写入仓库或本记录。实测结束后管理员长连接正常关闭。

## 交互与状态

| 操作 | 飞书可见结果 | 本机核对 |
| --- | --- | --- |
| 主屏结构化 @管家 `/forge new forge-stage2-smoke-20261130 …` | 原根消息下出现第 1 步卡，编号 `F-0001` | 独立 DB 仅 1 个 `deconstruct` 会话和 1 条 `forge_start`；`origin_root_id` 等于入站消息 ID；本体写入 0 |
| 同一话题 `/forge status` 与 `/forge template` | 两条回执均位于原话题；模板展示 3 个角色及 Workflow/环境字段 | 会话与审计不变 |
| 同一话题 `/forge propose F-0001 <JSON>` | 第 2 步“搭建”卡回原话题 | 3 角色、5 节点与人审关口入库；`source.kind=goal` 且哈希等于原目标；新增 1 条 `forge_proposal` 回执，无文件写入 |
| 同一话题 `/forge init F-0001` | 回执“草稿已创建并写入审计” | 只在 `crews/forge-stage2-smoke-20261130/` 生成 9 个 starter 文件；初始化回执、审计行和磁盘包哈希一致；未决意图 0 |
| 同一话题 `/forge files` 与 `/forge show …/IDENTITY.md` | 列出 9 个文件；单文件内容与完整旧 SHA-256 可见 | 只读；旧 SHA 与磁盘一致 |
| 同一话题 `/forge put …/IDENTITY.md <旧SHA>` | 回执给出前后文件与整包哈希 | 仅该身份文件改变；新增 1 条资产回执与审计，实际文件哈希和审计链头一致 |
| 同一话题 `/forge put …/wiki/crewforge-smoke.md new` | 新 Wiki 回执及新 SHA-256 | 文件数 9→10；新增 1 条资产回执与审计 |
| 同一话题 `/forge delete …/wiki/crewforge-smoke.md <新SHA>` | “已审计删除”回执 | 文件数 10→9；必需 WIKI/index 未变；整包哈希回到身份文件改稿后的值；累计 3 条资产回执、4 条首尾相接的本体审计，未决意图 0 |
| 同一话题 `/forge ready F-0001` | 正确返回 `FORGE_PROPOSAL_PACK_MISMATCH` | starter 只有 1 角色，提案要求 3 角色；会话仍 `scaffold`，`pack_hash/eval_json/release_json` 均为 `NULL`，无报告或正式包 |

## 验收边界

本轮真实验证了第 2 步消息入口、原话题归拢、受控文件新增/修改/删除、预像与审计回执，以及不匹配草稿无法进入试跑。`ready` 的**正向通过**尚未实测：需要先经同一受审计接口补齐 3 个角色的 Skill、Wiki、Workflow、评测资产，并通过静态检查。提案和资产目前由管理员提供，尚无自动生成器；第 3 步真实模型评测与第 4 步审批发布仍未接到管理员入口。PR15 保持 Draft。
