# 20 个模块的独立规格与验收

原始模块表见[第 02 册 §2.2](../source/02-CrewOS-技术架构与施工图深度拆解.md)。每个模块有独立 Spec、Plan/Tasks 和 Harness；状态按实际证据更新。

| 模块 | 层级 | 批次 | 状态 |
| --- | --- | --- | --- |
| [01-sqlite-store · SQLite WAL 与持久账本](01-sqlite-store.md) | L5 | M1 | 部分：18 张现行表、事务、复合唯一键、事件归档与 WAL 回收已测；文档投递 outbox 已离线测，迁移版本和多实例维护锁未做。 |
| [02-graceful-lifecycle · 优雅启停](02-graceful-lifecycle.md) | L5 | M1 | 部分：停收、排空、租约释放与刷盘已测；macOS LaunchAgent 常驻和杀进程恢复通过真实飞书续测；跨平台服务管理未做。 |
| [03-ontology-fence · 只改团队本体围栏](03-ontology-fence.md) | L5 | M1 | 部分：已实现本体文件路径白名单与符号链接、越界拦截，并有单元验收；补丁事务、审计和回滚未做。 |
| [04-openclaw-bridge · OpenClaw 角色调度](04-openclaw-bridge.md) | L3 | M1 | 部分：Gateway 假服务契约测试；Pi 飞书双角色闭环通过，五角色候选已完成节点、独立 Docker 测试与审计及初次交付；终审返工超时，原位修订与最终完成待验。真实 Gateway 未验收。 |
| [05-access-guard · 三层角色空间](05-access-guard.md) | L3 | M1 | 部分：路径守卫、符号链接祖先检查、目录准备和声明产物读写校验已测；OS 级隔离未做。 |
| [06-model-proxy · 模型路由与熔断](06-model-proxy.md) | L3 | M1 | 部分：真实工具调用、角色模型覆盖、用量费用入账与预算熔断已测；网关级多提供商治理未做。 |
| [07-lane-triage · 三车道并发隔离](07-lane-triage.md) | L2 | M1 | 部分：进程内信号量已实现，压力及取消未测。 |
| [08-durable-workflow · 持久化工作流](08-durable-workflow.md) | L2 | M1 | 部分：五角色与生成三角色包均完成真实飞书项目；生成包两道人审、终审打回、失败后 `/retry`、三文档原位修订与最终完成已测。重叠进程修复与真实重启恢复仍待现场复测；pi-durable、完整多实例和其他外部 outbox 未验收。 |
| [09-budget-telemetry · 双维预算与追踪](09-budget-telemetry.md) | L2 | M1 | 部分：真实模型费用入账、群内 `/budget`、发布前熔断及负责人预算重启后的五角色交付已在测试群实测；服务商账单对账未做。 |
| [10-feishu-channel · 飞书双 Bot 入站](10-feishu-channel.md) | L1 | M1 | 部分：业务 Bot 的 Card 2.0、虚拟角色讨论、主屏预算/问答及五角色交付已实测；第二管理员应用在隔离群完成造队与审批。两个独立 LaunchAgent 已运行，管理员重启后群内回帖已实测；真实生产故障与独立角色账号仍待验收。 |
| [11-intake-parser · 多模态入站缓存](11-intake-parser.md) | L1 | M2 | 部分：PDF/Word/Excel/图片在真实飞书原话题完成下载、账本及角色引用验收；图片无视觉 provider 时只入 `needs_vision`。现场故障恢复与生产无网隔离待验。 |
| [12-acp-adapters · ACP 特种角色插槽](12-acp-adapters.md) | L3 | M2 | 部分：固定 ACP SDK 与假 stdio 代理契约测试通过；真实 Codex 与 OS 隔离未验收。 |
| [13-docker-manager · 受限计算与预览容器](13-docker-manager.md) | L4 | M2 | 单机生产形态已真实验收：飞书终审批准后在独立账户的专用 rootless daemon 自动启动预览并回帖原话题；租约隔离、回收、重启与备份恢复已实测。独立物理主机与跨主机恢复未覆盖。 |
| [14-safe-fetch · 公网抓取防 SSRF](14-safe-fetch.md) | L4 | M2 | 部分：公网 IP 分类、DNS 答案验证、固定 IP 建连、逐跳重定向核验及大小/超时限制已实现；Fake-IP DoH 与真实网络对抗测试未做。 |
| [15-feishu-doc-sync · 唯一文档乐观锁同步](15-feishu-doc-sync.md) | L1 | M2 | 部分：局部修订、revision 冲突、Mermaid PNG 已在测试租户实测；生成团队的新项目完成三份 Docx 创建、同话题展示、打回后各按原 ID 更新。旧稿迁移与批注锚点仍待验收。 |
| [16-board-and-surgery · 公共事实黑板与局部修订](16-board-and-surgery.md) | L4 | M2 | 未开始。 |
| [17-incident-healer · 线上故障聚合与热修](17-incident-healer.md) | L2 | M2 | 部分：故障聚合、去敏黑匣子、通知幂等与管理员热修“批准待发布”入口已测，隔离群实证告警卡、审阅和一次性批准；自动补丁评测、版本发布和续跑未完成。 |
| [18-agent-wiki · 角色专属知识库](18-agent-wiki.md) | L4 | M3 | 部分：五角色分别加载声明的 Skill 与私有 Wiki；编译、检索和引用证据未做。 |
| [19-web-console · 指挥台与增量事件](19-web-console.md) | L1 | M3 | 施工中：本机只读看板、SSE、正式产物快照与受限 API 已合并；W-06 本机只读双版本逐行 Diff 与 W-07 真实租约预览已在真实飞书项目中验收。来源引用、生产 SSO 授权与管理操作未完成。 |
| [20-crewpack-forge · 团队包与造队生态](20-crewpack-forge.md) | L5 | M4 | 部分：本机 CLI 发布链和隔离飞书 CrewForge 四步已验；F-0003 的 6/6 基础模型评测、正式包发布及生成团队三文档/两关口真实业务链已验。自动语义造队、跨机器信任、卸载及真实热修仍未完成。 |
