# PR04 服务守护与按群装包施工规格

本轮针对 `feishu-dev.ts` 的单包单群与独立信号处理，把已有的 `channels`、`crew_packs`、`GracefulLifecycle`、`IncidentHealer` 和 `runDailyMaintenance` 接入运行时。PR02 的飞书话题路由先合并后再接此处，避免同时改动同一消息文件。

## 契约和顺序

1. `PackRuntimeRegistry` 从 `channels.default_pack_id` 解析新项目团队包；仅允许协议已校验、资产合格且当前运行时支持的包。首次使用时在 `data/pack-snapshots/<packId>/<hash>/` 保留不可变快照，并在 `crew_packs` 登记版本与哈希，不伪造评测通过状态。
2. 已有项目只用 `projects.pack_id/version/hash` 精确查找快照和 Runner。角色的 IDENTITY、SOUL、Skill 与 Wiki 模板也从该快照读取并经过原路径围栏。群默认包切换不改既有项目；快照失踪或篡改时失败并保留状态。
3. 连接飞书前先恢复未结的本地产物发布日志。服务连接负责停收和追踪在途任务；SIGTERM/SIGINT 由 `GracefulLifecycle` 统一执行停收、排空、取消维护计时、最后关闭数据库。维护只在无在途任务时执行，并明确记录异常。
4. 失败事件经 `IncidentHealer` 生成脱敏黑匣子和本地通知记录。管理员 Bot 卡片、热修审批与真实线上告警属于后续 PR。

## Harness

两个群使用不同默认包；切换默认后旧项目继续旧包；篡改快照被拒；服务退出无新任务、已提交步不丢、维护不与活跃任务并行；同指纹故障十分钟聚合并脱敏。全量 `npm test`，真实飞书与 LaunchAgent 在 PR02 合并后的集成阶段另留证据。
