# 当前项目与外部依赖深度分析

分析时间：2026-11-29。工作目录起始状态为空 Git 仓库，用户附件是唯一已有产品资产。原文完整保存在 `docs/source/`，工程化拆出的标杆团队包保存在 `crews/fullstack-product-crew/`，未把附件中的角色指令当作本次 Codex 指令执行。

## 业务主链与边界

用户体验由常驻业务群、独立话题、管理员管家 Bot、唯一飞书文档和 Web 指挥台组成。真正的完整闭环必须证明：需求到项目一对一绑定；角色分工交接；校验与人工拍板；预算及错误可停；产物/事件可追溯；重启可恢复。2026-11-29 已用独立两角色包在飞书测试群跑通“需求 → 真实 Skill/产物工具 → 范围书 → 人工选择关口 → 架构契约”的最小纵向切片；五角色研发、审计、文档链仍待实施，见[主链路审查](mvp-critical-path-audit.md)。

规范中「平台内核冻结」针对**运行时造队与热调**，不禁止开发者在构建 CrewOS 时修改 `packages/` 和 `apps/`。团队包在项目启动时按版本和哈希锁定；热调应产生新版本，不能原位悄悄改变运行中项目。

## 已核实的技术前提

| 规范写法 | 核查结果与施工决定 |
| --- | --- |
| `Node.js 24 + node:sqlite WAL` | 本机 Node 24 可运行，当前 13 表 DDL、复合唯一键与事务已通过测试。原文“12 表”是计数误差。 |
| `pi-durable defineTask / defineSignal` | [官方 README](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md)显示 API 为对象定义的任务/信号，SQLite 从 `@earendil-works/pi-durable/storage/sqlite/node` 导入；原文伪代码的函数签名和导入路径不能直接复制。该包自称 experimental，需精确锁版本并做升级契约测试。 |
| OpenClaw Gateway Protocol v4 | [官方客户端文档](https://github.com/openclaw/openclaw/blob/main/docs/gateway/clients.md)建议将 client 和 protocol 同版本精确锁定并与 Gateway 实测；wire v4 不等于所有 Gateway 版本自动兼容。 |
| `@larksuite/openclaw-lark` 群 Bot | [官方插件 README](https://github.com/larksuite/openclaw-lark/blob/main/README.md)主要建议私聊场景，明确提醒群聊权限与数据泄露风险。CrewOS 群应用需先完成群绑定、发件人权限、租户隔离和工具最小授权，不能默认开放插件全部能力。飞书 Node SDK 的事件/WS 文档见[官方仓库](https://github.com/larksuite/node-sdk)。 |
| 飞书 Node SDK Channel | [官方 Channel 文档](https://github.com/larksuite/node-sdk/blob/main/docs/channel.md)提供长连接、群白名单、消息归一化与回执；当前精确锁定 `@larksuiteoapi/node-sdk@1.77.0`。归一化的 `senderId` 优先 `open_id`，而项目负责人字段是 `union_id`，因此需启用 `includeRawEvent` 并在缺少原始 `union_id` 时拒绝入站。SDK 的内存去重不能替代 SQLite 复合唯一键。 |
| `feishu-docx-engine` | npm registry 查询在 2026-11-29 返回 404，标记为 2026-10-14 下架。不能按原文包名直接安装；第 15 模块先锁飞书 Docx 官方 API 契约，再比较可维护的开源替代或自建薄适配层。 |
| CC Switch 多模型网关 | [官方仓库](https://github.com/farion1231/cc-switch)的路由/Failover 是其本地代理能力；需要确定服务器部署、健康检查和管理接口，不把桌面端 Tauri UI API 误当服务端 SDK。 |

## 关键风险与对应 harness

1. **飞书双 Bot 的多租户权限**：群成员无法天然获得运行任意工具的授权。用群绑定、操作者身份、角色工具白名单和回调签名验收；异常用户发 `/stop` 与审批回调必须拒绝。
2. **持久工作流与外部副作用**：本地书签可以保证已提交步不重跑，但外部发送卡片/文档写入需要远端幂等键或可恢复 outbox。通过“副作用后、落本地库前”强杀进程测试，不能凭模拟结果宣称恰好一次。
3. **角色隔离**：`cwd` 和路径检查仅是应用层约束，不能阻止同一 Unix 用户直接读写别的目录。生产验收必须在沙箱/容器级用不同挂载和权限验证。
4. **预算真实性**：必须计入失败、取消和重试的模型费用；如果供应商不返回 usage，按未知费用阻断或采用保守预留，不能默认为零。
5. **团队包可复现**：`environmentContract` 记录抽象能力和工具，不记录 API Key。`doctor` 应报告能力差异；不能承诺任意外部系统“100%”同质运行。
6. **唯一飞书文档**：远端 `revision_id`、块级替换和画板类型取决于真实 API；必须在飞书测试租户验证人工手改冲突与批注保留。
7. **标杆包资产完整性**：原始样板中的头像路径未附头像文件，Promptfoo provider 目标脚本也未包含在附件中。静态反空壳检查可通过，但实际 UI 头像与黄金评测执行需要补齐，不把样板文本等同于可直接投产。
8. **澄清问题校验契约缺口**：样板工作流声明 `max_three_clarify_questions`，评测读取 `brief/questions.json`，但 `crew.yaml` 和该节点均未声明这一产物。原始规范保持不改；运行时校验对缺失文件失败，后续须发布修订版团队包并补相应输出与评测。

上述事项是施工约束和待验证问题，不改写用户原始规范。对应每项在 `docs/modules/` 留有明确 harness。
