# 飞书测试应用联调手册

此手册只针对业务 Bot 的 M1 接入验收。开发命令使用官方 Node SDK 长连接，根需求须在白名单测试群 @Bot，已绑定项目的话题补充可不重复 @；它目前把需求写入 SQLite 并处理 `/status`、`/budget`、`/stop`、`/help`，**不启动模型、角色工作流或管理员 Bot**。

## 本地准备

1. 在飞书开发者后台给测试应用启用机器人能力、长连接事件订阅 `im.message.receive_v1`、消息收发权限，并将 Bot 加入一个独立测试群。确保推送事件包含发送者 `sender.sender_id.union_id`；若只有 `open_id`，当前代码会拒绝处理并打印不含用户数据的提示。
2. 复制仓库根目录 `.env.local.example` 为 `.env.local`，只在本机填 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_TEST_CHAT_ID`。海外 Lark 才将 `FEISHU_DOMAIN` 改成 `lark`。`.env.local` 被 Git 忽略，不要在聊天、Issue 或日志中粘贴密钥。
3. 在仓库根目录运行 `npm ci`、`npm run feishu:dev`。看到 `test channel connected` 才代表 WebSocket 握手成功；该行本身不代表事件权限、话题或发送能力通过。

测试时使用自然语言即可，不要求照抄示例句子。根需求需要通过飞书的 @ 选择器选中 Bot；在已绑定项目的话题内直接补充即可。不要为了测试更改正常表达方式。

## 实际验收步骤

| 步骤 | 测试群操作 | 应观察到 |
| --- | --- | --- |
| 1 | @Bot 发送需求 A | Bot 在该消息话题回执一个项目 ID；SQLite 项目表增加一行，`feishu_root_id` 是根消息 ID |
| 2 | 在同群另发 @Bot 需求 B | 第二个项目 ID 不同；两个项目的群 ID 相同，根 ID 不同 |
| 3 | 在 A 话题直接回复补充文本 | 不增加项目；A 的事件流新增一次 `thread_message` |
| 4 | 在 A 话题由非负责人 @Bot 发送 `/stop` | 返回拒绝；A 仍活动，B 不受影响 |
| 5 | 在 A 话题由负责人 @Bot 发送 `/budget`、`/stop` | 预算从 SQLite 返回；A 变为 `stopped`，B 保持活动；不触发模型 |
| 6 | 群外私聊、未 @Bot 或不在白名单的群发消息 | 不建立项目，不产生交付回执 |

重复投递可通过飞书重试或测试夹具验证；本地测试已覆盖数据库层幂等，真实网关重投证据尚待收集。测试后可用 `node dist/apps/server/src/cli.js status <项目ID>` 查看项目状态，或查询本机 `data/crewos.sqlite`。不要把真实群消息正文上传到公开仓库。

## 已知边界

- SDK 消息归一化会优先用 `open_id` 填 `senderId`，因此适配器从原始事件提取 `union_id`；缺失时宁可丢弃，也不把别人的 ID 当作负责人。
- 开发入口在 SDK 事件回调内等待发送回执。正式版须增加持久发送队列和投递超时处理，再验证飞书事件 ACK 的时限以及进程在“发送成功但本地未记账”时的恢复行为。
- `rootId` / `threadId` 在真实话题群中的组合需要通过抓取去敏结构字段验证；当前映射以 SDK `rootId` 为准，不将未证实的 `threadId` 当作根消息 ID。
- 卡片审批回调和管理员 Bot 不在此命令内；完成 M1 仍需独立验收。
