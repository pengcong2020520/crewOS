# PR15 · 管家群第 2 步消息入口本地验收

日期：2026-11-30。范围：独立管理员应用的消息处理器、本机 SQLite 与受控草稿文件系统。此记录是本地 harness，尚未启动管理员长连接，也未向飞书发送新命令。

## 本轮可调用路径

1. `/forge new <pack-id> <目标>` 建立绑定管理员与根话题的会话；`template` 给出可编辑的角色、Skill、Workflow、Wiki 和环境契约 JSON。
2. `/forge propose <会话号> <JSON>` 只接收 `roles/workflow/environmentContract`；来源目标哈希由服务端生成，同一飞书消息按消息 ID 幂等，不覆盖已保存提案。
3. `/forge init` 用会话固定意图创建 starter 草稿；重复初始化核对审计哈希链后返回原会话。`files/show` 返回受审计文件与预像 SHA-256。
4. `/forge put` 与 `/forge delete` 以旧哈希为条件写入，复用本体围栏、持久意图、前后包哈希与逐文件审计；`ready` 只有在完整审计链、提案拓扑及静态 doctor 全绿后进入试跑。

## 执行与结果

- `npm run build && node --test dist/test/admin-crewforge.test.js`：14/14 通过。覆盖提案伪造、重放冲突、初始化重试、原话题路由、文件读取、旧哈希冲突、包外路径拒绝、删除审计、未审计外部改动拒绝、阶段竞争时不保留未决意图、静态门禁失败，以及完整草稿通过门禁进入试跑。
- `npm test`：201/201 通过。没有执行真实模型评测、正式打包或发布。
- 此阶段所有卡片按钮仍不可变更本体或批准发布。`ready` 的“试跑”仅是状态转换，真实模型试跑尚未从管理员入口触发。

## 外部验收待办

在隔离运维群以已授权管理员身份实际发送 `template → propose → init → files/show → put/delete → ready`，核对消息归属原话题、飞书卡片显示、群内复制与编辑体验及私有 SQLite 审计。管理员长连接不能与旧服务抢收；本记录不能替代该验收。
