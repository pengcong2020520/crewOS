# 管家 Bot 隔离群真实联调 · 2026-11-30

环境：PR15 候选 `codex/admin-bot-crewforge`；「AI 管理员助手」与业务 Bot 为不同飞书应用。另建「CrewOS 管家隔离联调」普通群，仅测试账号与管理员 Bot；管家进程使用独立 SQLite，群白名单仅包含此群。业务 Bot 的常驻进程未停止。凭据从本机旧服务配置在进程内加载，未复制到仓库或记录中。

| 环节 | 现场结果 |
| --- | --- |
| 身份与权限 | 管家应用 tenant token、Bot info 均返回成功，应用状态为启用。OAuth 有 `im:message.group_at_msg:readonly` 和 `im:message:send_as_bot`；未开通 `im:message.group_msg`。飞书群列表仅包含新隔离群。消息历史 API 因缺少 `im:message.group_msg` 返回 230027，不计入本次验收。旧交接文件中的管理员 Bot `open_id` 与现值不一致，运行时不使用它。 |
| 长连接 | 候选进程报告 `CrewOS admin channel connected.`，随后完成群内消息与卡片收发；测试后已主动关闭。 |
| 造队入口 | 测试账号在群内结构化 @管理员 Bot 发送 `/forge new crewforge-canary …`；同话题出现「CrewForge · 第 1 步：拆解」Card，展示团队、目标与会话号 `F-0001`。SQLite 中恰有一条 `deconstruct` 会话和一条 `forge_start` 回执，群与已认证操作者一致。 |
| 状态查询 | 群主输入框结构化 @Bot `/forge status F-0001` 立即得到阶段卡；会话数与回执数仍各为 1，本体写入、未决修改意图均为 0。旧实现把状态卡回复到这条查询命令，产生第二个根话题。 |
| 原话题路由复测 | 修复候选重启后，群主输入框 @Bot 新建 `crewforge-canary-two`，得到 `F-0002`；再次从群主输入框 @Bot `/forge status F-0002`。飞书 UI 显示第一条造队话题新增第二张阶段卡，状态查询的根消息下没有卡片回帖。SQLite 恰有两条立项会话、两条 `forge_start` 回执；旧 `F-0001` 的来源根消息为 `NULL`，新 `F-0002` 已绑定原根消息；本体写入与未决修改意图均为 0。 |

本次发现后，候选增加 `origin_root_id` 持久字段，把新会话的状态卡回到原造队话题；已有会话缺少可核实原话题时不迁移猜测。路由修复已通过离线假通道回归与上述飞书 UI 复测。候选结束后主动关闭，业务 Bot 保持运行。本次只真实验证管理员应用、入口卡和状态查询；拆解生成、搭建、真实模型试跑、定型发布、告警热修按钮与回调均未接线，不能据此宣称四步闭环完成。
