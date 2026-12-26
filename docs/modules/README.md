# 20 个模块的独立规格与验收

原始模块表见[第 02 册 §2.2](../source/02-CrewOS-技术架构与施工图深度拆解.md)。各模块分别记录规格、实施计划和验收证据。下表区分历史现场、当前代码测试与待验收项目。核对最近一次主线与部署边界时，请先看[当前交接](../implementation/current-handoff.md#验证与现场边界)。

| 模块 | 层级 | 批次 | 状态 |
| --- | --- | --- | --- |
| [01-sqlite-store · SQLite WAL 与持久账本](01-sqlite-store.md) | L5 | M1 | 部分：事务、复合唯一键、事件归档、WAL 回收及工作流、工坊、预览账本已测；文档投递 outbox 已离线测，同库维护租约、定时去重和核心库首个迁移版本已测，动态组件表未统一版本化。 |
| [02-graceful-lifecycle · 优雅启停](02-graceful-lifecycle.md) | L5 | M1 | 部分：停收、排空与刷盘已测；Linux 常驻两个 Bot 的故障重启和受控 VM 冷启自启已实测。整机重启、活动预览租约中的故障恢复未验。 |
| [03-ontology-fence · 只改团队本体围栏](03-ontology-fence.md) | L5 | M1 | 部分：已实现本体文件路径白名单与符号链接、越界拦截，并有单元验收；补丁事务、审计和回滚未做。 |
| 04 · 已删除的桥接入口 | L3 | M1 | 已退役；旧链接保留短页，现行路线见运行时精简决策。 |
| [05-access-guard · 三层角色空间](05-access-guard.md) | L3 | M1 | 部分：路径守卫、符号链接祖先检查、目录准备和声明产物读写校验已测；OS 级隔离未做。 |
| [06-model-proxy · 模型路由与熔断](06-model-proxy.md) | L3 | M1 | 部分：手写 Messages 执行器与原生编码桥已删除，`pi`、重型 `codex`、群聊与正式评测统一经 Bifrost 与出口账本运行，合成回执核对已测；多提供商治理未做。 |
| [07-lane-triage · 三车道并发隔离](07-lane-triage.md) | L2 | M1 | 部分：进程内信号量已实现，`pi` 走 `standard`、`codex` 走 `heavy` 车道已离线测；高并发压力测试未做。 |
| [08-durable-workflow · 持久化工作流](08-durable-workflow.md) | L2 | M1 | 部分：历史五角色与生成包有飞书现场记录。`pi` 与 `codex` 的 durable attempt 到出口账本、共享事实板、P0/P1 审计收敛、黑盒预探针和 `eval_candidates` 捕获已做离线合成核对；现行五角色从立项到同一文档读回和预览取件的连续现场样本、执行中断电、完整多实例和其它外部 outbox 未验。 |
| [09-budget-telemetry · 双维预算与追踪](09-budget-telemetry.md) | L2 | M1 | 部分：真实模型费用入账、群内 `/budget`、发布前熔断及负责人预算重启后的五角色交付已在测试群实测；服务商账单对账未做。 |
| [10-feishu-channel · 飞书双 Bot 入站](10-feishu-channel.md) | L1 | M1 | 部分：既有五角色交付与独立管理员造队已实测。新增群聊/显式立项分离、管理员群设置、独立讨论账本及原位摘要，通过自动化和真实卡片 API；新路由/卡片与常驻升级已在登录飞书网页版连续操作；本轮普通群聊引用的无 @ 投递和独立角色账号未验。 |
| [11-intake-parser · 多模态入站缓存](11-intake-parser.md) | L1 | M2 | 部分：PDF/Word/Excel/图片在真实飞书原话题完成下载、账本及角色引用验收；图片无视觉 provider 时只入 `needs_vision`。现场故障恢复与生产无网隔离待验。 |
| [12-acp-adapters · 原生编码桥插槽](../archive/implementation/12-acp-adapters.md) | L3 | M2 | 已退役（2026-12-06）：执行器、协议 SDK、套接字桥、预检与核账脚本及其数据表已全部删除，`scripts/check-removed-runtimes.mjs` 守卫阻止回流；重型工程角色待 Step 7 接入 Codex Harness。施工记录移入归档。 |
| [13-docker-manager · 受限计算与预览容器](13-docker-manager.md) | L4 | M2 | 部分：本机 Linux 原生文件系统、双 UID 与双 rootless daemon 常驻隔离已实测；上一轮 P-0017 终审后自动启动预览、原话题回帖、同租约网关重建、W-07 交互及负责人停止后的实际资源释放已验。daemon 故障、自然到期、独立物理主机及跨主机恢复未测。 |
| [14-safe-fetch · 公网抓取防 SSRF](14-safe-fetch.md) | L4 | M2 | 部分：公网 IP 分类、DNS 答案验证、固定 IP 建连、逐跳重定向核验及大小/超时限制已实现；Fake-IP DoH 与真实网络对抗测试未做。 |
| [15-feishu-doc-sync · 唯一文档乐观锁同步](15-feishu-doc-sync.md) | L1 | M2 | 部分：局部修订、revision 冲突、Mermaid PNG 已在测试租户实测；生成团队的新项目完成三份 Docx 创建、同话题展示、打回后各按原 ID 更新。旧稿迁移与批注锚点仍待验收。 |
| [16-board-and-surgery · 公共事实黑板与局部修订](16-board-and-surgery.md) | L4 | M2 | 部分：轻量 `SharedFactBoard`（`context/board.json`）已实现，按项目汇总批准决策、来源索引、未关闭 P0/P1 与产物清单，并只读注入 Pi/Codex 角色上下文；画板批注局部修订仍未开始。 |
| [17-incident-healer · 线上故障聚合与热修](17-incident-healer.md) | L2 | M2 | 部分：故障聚合、去敏黑匣子、通知幂等与管理员热修“批准待发布”入口已测，隔离群实证告警卡、审阅和一次性批准；自动补丁评测、版本发布和续跑未完成。 |
| [18-agent-wiki · 角色专属知识库](18-agent-wiki.md) | L4 | M3 | 部分：P-0019 五角色各有本角色 external_wiki_retrieval 事件，docs 文末 Wiki refId 与自身命中一致；静态索引/锁定包隔离已测。逐个 Skill 文件读取、模型主动 wiki_search、群讨论路径、Vault/向量/热写未整体实测。 |
| [19-web-console · 指挥台与增量事件](19-web-console.md) | L1 | M3 | 施工中：业务指挥台的飞书配对、页内控制、群配置与完整账单已实测；独立管理员工坊完成编辑、评测、发布及群激活。上一轮 P-0017 的 W-07 同租约交互、负责人停止及 W-06 同版三份纯正文 SHA 核验均已实测；生产 SSO 未做。 |
| [20-crewpack-forge · 团队包与造队生态](20-crewpack-forge.md) | L5 | M4 | 部分：CLI 与隔离管理员四步造队已验；独立 Web 工坊真实走通精确版本克隆、CAS 编辑、doctor、8/8 签名模型评测、固定 ZIP 发布下载及准入群独立激活。外部 GitHub 团队来源尚未开放。自动语义造队、完整热修发布、异机信任与卸载未完成。 |
