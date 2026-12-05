# 飞书测试用户 CLI 真实收发记录

2026-12-05 14:10 CST，在个人测试租户的准入群验证 PR #92 的测试用户 CLI。测试应用已发布，用户完成 OAuth 授权；令牌与 App Secret 均保存在仓库外，本文不记录凭证或群 ID。

| 检查 | 现场结果 |
| --- | --- |
| 授权与身份 | CLI `status` 返回 `authenticated=true`、`scopesReady=true`；`whoami` 返回 `expectedOwnerVerified=true`。授权包含 `im:message`、`im:message.send_as_user`、`im:message.group_msg:get_as_user`、`offline_access`。 |
| 用户身份发送 | 只发送一次 `/status`，飞书回执为 `om_x100b7e0ee22b9cb4c4a9834650d9d92`，`senderType=user`、`senderVerified=true`。随后用官方消息获取接口读回同一 ID、同一准入群、`sender_type=user` 和正文 `/status`。 |
| CrewOS 入站 | 常驻业务服务日志在 14:10:22.827–14:10:22.994 CST 依次记录准入群 `allowlisted=true`、`admitted`、`pack_resolved`、`ingested kind=slash`。日志不包含该条消息 ID 或入站 `union_id`，因此只可与同一时间的回帖和消息内容合并归因，不能把日志单独当作精确身份回执。 |
| Bot 回复读回 | 飞书群消息列表返回 Bot 消息 `om_x100b7e0ee234c8a8c1f6753e5540779`，`sender_type=app`；其 `parent_id` 与 `root_id` 都是上述用户消息 ID，正文为 `/status` 的活动项目与队列摘要。飞书创建时间相差约 1.2 秒。 |
| 副作用 | 只读活库查询显示发送后没有新增项目、运行时尝试或群讨论轮次。`/status` 在 CrewOS 中走同步控制路径。 |

本次证明个人测试用户可在后台发出文本命令、CrewOS 常驻服务接收，并在原消息下由 Bot 回答；未测试卡片点击、文档外观、模型付费工作流，也未验证本轮入站事件的独立 `union_id` 字段。PR #92 的 CLI 代码在测试时为 `338555e683b37f431835f4012666bd557e437a02`；接收侧是个人测试租户既有的常驻服务。
