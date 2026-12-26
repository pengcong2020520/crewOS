# 测试常驻库换库：数据归类与执行契约

本清单按 `apps/server/src/store/schema.sql`、`db.ts` 及各运行时构造函数盘点。目标是把旧测试环境的业务运行历史留在可回滚的冷备中，新库仅承接仍有用的团队配置。现行 `schema.sql` 的 28 张表、运行时动态创建的 8 张表及旧库可能残留的退役会话表列于下表；旧版本可能出现的 `media_parse_cache_legacy` 与未来未知表按缓存或未知历史跳过，并在 dry-run 中列出实际行数。

| 表 | 归类与处理 | 理由 |
| --- | --- | --- |
| `channels` | 团队配置：迁 | 群绑定、名称、域、默认团队、两级预算、业务背景及创建时间是继续运营的入口。失效默认包改为内置默认包。 |
| `channel_config_versions`、`channel_config_changes`（动态） | 团队配置：迁 | 群配置版本与变更记录属于设置审计；默认包回退时追加一条本地变更。 |
| `feishu_user_identities`、`feishu_role_images` | 团队配置：迁 | 应用内 `open_id` 到 `union_id` 的身份映射及角色形象键仍供群与角色展示使用。 |
| `crew_packs` | 团队配置：按版本条件迁 | 每个包保留群默认包或已发布会话指向的当前版本，以及最新登记的可用版本；其余旧登记以 `historical_version` 跳过。内置包登记须与当前仓库 `crews/` 的版本和哈希相同。保留行的路径仍指向新根下恢复的不可变快照。 |
| `crewforge_sessions` | 团队配置：条件迁 | 仅 `published` 会话构成已发布团队包的运行时入口；只复制保留版本对应的哈希一致正式 ZIP。草稿和未完成发布不迁。 |
| `projects`、`project_refs`、`step_checkpoints`、`project_events` | 项目运行与账本历史：不迁 | 项目身份、短号、检查点、费用事件与原团队锁定版本共同构成旧项目历史。 |
| `idempotent_hooks`、`feishu_gate_cards`、`artifact_revisions`、`feishu_doc_bindings`、`doc_delivery_outbox`、`project_execution_leases` | 项目运行与账本历史：不迁 | 旧项目的远端副作用、审批卡、产物、文档同步和执行租约不能在空项目库中重放。 |
| `source_ledger`、`eval_candidates`、`incident_alerts`、`ontology_tuning_commits` | 项目运行与账本历史：不迁 | 来源账本、打回考题、故障及热调审计反映旧项目或旧包的历史，不是当前群配置。 |
| `forge_eval_jobs`、`forge_web_requests`、`admin_action_receipts`、`forge_mutation_intents`、`incident_hotfix_approvals` | 项目运行与账本历史：不迁 | 付费评测、管理员请求回执、未完成写入意图和热修审批属于旧操作；不能在新库续跑。 |
| `maintenance_state` | 实例运行状态：不迁 | 定时完成日与临时租约属于旧库。新库按自己的业务数据安排维护。 |
| `preview_leases`、`runtime_attempts`、旧库的 `runtime_attempt_reconciliations` 和 `runtime_sessions` | 项目运行与账本历史：不迁 | 预览租约、运行尝试及费用补记强依赖旧项目；退役会话表和旧补记表只计入跳过统计，新库不建这两张表。 |
| `business_action_receipts`、`business_config_cards`、`business_project_summaries`、`business_group_reply_links`（动态） | 项目运行与账本历史：不迁 | 旧群消息和远端卡片的幂等回执、项目摘要不应在换库后触发恢复或占用请求号。群设置本身由 `channels` 保存。 |
| `preview_stop_requests`、`channel_discussion_turns`（动态） | 项目运行与账本历史：不迁 | 旧预览停止意图、日常群聊正文和费用属于旧执行历史。 |
| `media_parse_cache`、旧版可能存在的 `media_parse_cache_legacy` | 可重建缓存：不迁 | 解析结果由来源文件、解析器与版本生成；旧项目来源也已留在冷备。 |

## 文件归类

| 路径 | 处理 | 理由 |
| --- | --- | --- |
| `data/crewos.sqlite`、`-wal`、`-shm` | 整组移入冷备；新库继承旧主库模式与访问 ACL | WAL 中可能仍有未 checkpoint 的已提交数据；文件组必须在停服后一起移动。Linux 双账户共享库的具名 user/group 权限及 mask 也必须保留，不能只看 ACL 条目上的 `rw-` 而忽略 `#effective:r--`。 |
| `data/pack-snapshots/` | 整目录冷备，再按保留登记版本复制哈希一致的快照 | 旧版本的不可变本体只在冷备中保留。 |
| `data/forge-releases/` | 整目录冷备，再复制保留版本的已发布 ZIP | `installPublished()` 依赖固定 ZIP、报告与锁的完整字节。 |
| `workspace/`、`data/external-runtimes/`、`data/agent-homes/`、`data/intake/`、`data/archives/`、`data/incidents/` | 整目录冷备，不回填 | 项目草稿、外部运行时状态、素材和诊断都对应旧项目。 |
| `data/forge-reports/`、`data/forge-eval-usage/`、`data/forge-eval-diagnostics/` | 整目录冷备，不回填 | 旧付费评测报告与用量历史不作为新库中的待续任务；正式 ZIP 自带发布所需报告。 |
| `crews/` | 保留仓库目录 | 内置包仍由当前代码提供；工坊发布包从固定 ZIP 和不可变快照恢复。 |
| `data/model-gateway/` 与 `.env*` | 不触碰 | 模型网关和私密配置不属于本次 CrewOS 业务库换库。 |

工具只读核查旧库并逐项打印迁移和跳过行数；`skippedPacks` 说明每条未保留登记行的原因。它按当前代码的 `serviceRuntimeCapabilities()` 与 `doctorCheckExecution()` 判断包是否可执行。dry-run 与 apply 均列出保留版本的清单或角色文件中仍提及、但当前服务未准入的运行时名称及文件位置；此项只报告，不改写快照，以免破坏哈希。`--apply` 前确认业务、管理员、预览服务已停止，且旧库没有进程持有者。冷备目录与业务根须在同一文件系统，失败时停止并保留/恢复旧数据，不能直接重启服务。离线合成库与 CI 仅证明脚本行为；guest 操作和真实飞书链由维护者另行执行。

Linux 共享库在移走旧文件前读取主库模式与 `getfacl` 访问 ACL。新库建好后恢复到主库和当时存在的 WAL/SHM，保持原 mask，并逐个核对旧库有效 `rw` 的具名 user/group 条目；失败即回滚。关闭换库连接会清理 sidecar，因此后续 `CrewDb` 每次打开 WAL 后按主库扩展访问 ACL 对齐重新生成的 WAL/SHM。Ubuntu CI 用真实 `setfacl`/`getfacl` 和 `umask 0022` 覆盖换库及重新打开；不支持 POSIX ACL 的开发环境以确定性单元替身验证权限逻辑，不能据此宣称完成 guest 现场验收。
