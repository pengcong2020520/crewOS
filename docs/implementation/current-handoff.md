# CrewOS 当前交接 · 2026-12-03

当前阶段把既有文档偏好抽象成项目输出文档规范，并接入默认生成与飞书呈现链；上一阶段的业务体验与 Web 组件已合并。原始需求仍以[四册规范](../source/00-总览导航与阅读索引.md)为准；[模块索引](../modules/README.md)区分已实现、离线通过和真实验收，不将候选与常驻部署混为一谈。

## 用户已确认的行为

- 参考 [feishu-ai-team-starter@9ba616b](https://github.com/pengcong2020520/feishu-ai-team-starter/tree/9ba616b) 的呈现方式；保留 CrewOS 同群多项目按根消息定位的模型。
- 日常群聊用短文本；主屏 @Bot 不自动立项，只有 `/new` 明确开工。项目使用可读标题与一张原位摘要，详细补充、人工关口留在项目话题。
- “外部端攻防”已澄清为 Web 工坊／指挥台；已有能力提供真实组件，未实现的编辑、评测执行、发布不画假按钮。
- 按 PR → CI/CD → 回归 → 合并推进。真实联调由 Agent 操作已登录飞书，不让用户照抄话术代跑；用户已授权为联调暂停原服务，切换须唯一消费者、隔离数据，结束恢复。
- 优先使用可用的免费模型协助开发；不能因此放松角色、费用、凭据或验收围栏。

## 当前文档质量阶段

[项目输出文档规范](../reference/project-document-standard.md)是人工写作与运行时摘要的单一来源；[完整示例](../examples/service-escalation-plan.md)展示读者、结论、主链路、图表、责任和验收的承接。示例售后流程是演示方案，不是新增实现的业务功能。规则不机械迁移 README 120 行、固定五章或强制配图。

- 默认 Messages 只对本节点声明的 Markdown 加载有版本、有界的摘要；JSON、源码、审计首行与节点契约优先。缺失或坏摘要在模型调用前失败，不增加一次模型调用。构建与 Docker 镜像携带同一源文件，加载不依赖 cwd。
- 五角色可执行团队升为 **0.2.6**，文档官 Skill/Wiki 去掉固定五章、原生 Board/Vega 和全部批注保留等误导，保留人工置顶块原文、原始标杆与旧快照。
- 新云文档标题只用可读项目名和正文 H1，不再拼内部 key/UUID。新绑定持久化 `mermaidImageOnly`；有渲染器时转换正文不保留真实 Mermaid 源码，正式原稿和 hash 保留。旧绑定、旧 pending 与无渲染器代码降级保持兼容，不批量迁移。
- 当前图片仍在所属章节末尾，作者把图题与解读就近放在该节末尾；没有原生 Board、Vega-Lite 或任意 CSS 能力。

完整回归 **373/373**、类型和差异检查通过。完整示例已独立校对并完成本机 1440/390 阅读校样；真实飞书 API 创建并分享了规范及示例，示例读回 H1×1/H2×5/表格×3/图片×1、无 Mermaid 源码，同内容重试保留 ID 与修订号。主库前后仍为 14 项目 / 486 事件。PDF 导出因 `99991672` 未获得，飞书客户端外观与实际用户链接访问仍待验收；不把本地校样当作客户端截图。详见[本轮验收记录](../archive/acceptance/2026-12-03-project-document-quality.md)。

预检只使用独立库，未启动正式业务流程或额外模型，未切换长连接。新文档访问入口保存在本机 `document-delivery-quality` 工作树下被 Git 忽略的 `data/document-quality-preflight/live-report.json` 并已在任务中交付；该私有报告不入库。本轮规范与代码不重写历史已交付文档，旧完成书签不会被自动重跑。

## 已合并的业务体验基线

[PR29](https://github.com/pengcong2020520/crewOS/pull/29) `e08932c`、[PR30](https://github.com/pengcong2020520/crewOS/pull/30) `615ca1a`、[PR31](https://github.com/pengcong2020520/crewOS/pull/31) `d11fb11` 已合并，各五项检查及合并后主线 CI/CD 均成功。它们提供群聊／显式立项分离、管理员群设置、独立讨论账本、原位摘要、可信飞书配对的 Web 控件及只读工坊；成功查询后轮换摘要 token，防固定 SDK 吞重复点击。

该阶段 356/356 回归、合成浏览器和 10 次真实卡片 API 已通过，**新路由、卡片和配对仍缺真实桌面连续交互**，不包含 PR13。工坊 Web 编辑、运行模型评测、发布及生产 SSO 未完成；见[业务验收记录](../archive/acceptance/2026-12-02-business-experience.md)和[使用说明](../reference/feishu-business.md)。SDK 1.77.0 忽略表单值去重，无效设置需重新 `/bind`；终审自由意见用原话题 `/reject`。

## 常驻服务：保持旧版本

2026-12-03 本轮只读核实：主目录 `~/Documents/ChatGPT/crewOS` 为 `c2a2e1b`，工作树干净，业务 `cn.crewos.feishu-business` PID 1508、管理员 `cn.crewos.feishu-admin` PID 1503 均运行。本轮没有切换长连接、改主库配置或升级主目录。PR16/17、PR29～31 及本轮文档质量改动均未部署到常驻服务；查看源码不代表登录飞书后就能使用新入口。

旧主库维持 done 4 / stopped 6 / waiting_gate 4、1 个群、0 执行租约的最近基线。本轮 API 前后总数 14 项目 / 486 事件相同。PID、计数与版本仅代表上述核对时刻，下次先重新只读检查。升级前须制作新的一致性备份，不依赖 `/private/tmp` 中可能已清除的旧备份。保留旧团队快照，不能将旧项目强行升级为新团队哈希。

## PR13 独立候选

[#13](https://github.com/pengcong2020520/crewOS/pull/13) 仍是 Draft，HEAD `76e8229`，其 438/438 本地回归及五项 GitHub 检查通过，**没有合并或部署**。Pi 已完成受控单群五角色飞书链；ACP 只有严格离线及零工具真实回声，正式 broker/共同账本、工具/取消/飞书链未验；Gateway 已有真实控制面和零工具回声，真实文件工具、活动取消、unknown 恢复与飞书链未验。Messages 已有独立 attempt 账本的真实两角色回归，不能把其结果套到本轮主线入口。

详细证据与交接在 [PR13 分支](https://github.com/pengcong2020520/crewOS/blob/codex/runtime-adapters-acp-openclaw/docs/implementation/current-handoff.md)。本轮改动与 PR13 的 `feishu-dev.ts`、`lark-channel.ts`、模型、团队包等存在组合风险：整合时保留新的群聊默认及共享授权，也保留 PR13 的意图/费用账本、取消和运行时门禁，不能直接覆盖。本轮五角色团队升为 0.2.6、brief 仍为 0.1.2，保留旧包快照；PR13 的 0.2.4 不是部署版本。

## 下一位 Agent 的起点

1. `git fetch origin`，只读 `git show origin/main:docs/implementation/current-handoff.md`，核对 PR、两个服务和工作树。继续从 `origin/main` 新建工作树；不要在常驻主目录切分支，也不要在旧 PR13 工作树继续本轮前端。
2. 当前没有电脑控制工具；飞书 CLI 未授权，插件检索无可访问本机飞书的入口。工具恢复后按[联调手册](feishu-test-runbook.md)独立操作飞书跑连续链，使用独立库/群及唯一业务连接。API、VM 或合成浏览器不能替代真实点击。
3. 优先验 `/bind` 与旧项目不变、自然问答、显式 `/new`、原位摘要、两道人审、独立预算、停止、Web 配对与控制。遇不确定请求先核账，不再派发模型；结束恢复原服务并复核主库。
4. UI 验收和备份完成后再升级常驻部署，按原服务脚本保留回滚路径。macOS 没有 Linux 预览网关，不能承诺自动预览；PR16 的 rootless 生产形态仍仅在 Linux 客机实测过。
5. 后续再整合 PR13；Pi / ACP / Gateway 应接入同一写作规范加载器，当前 Messages 接入不能证明它们也已接通。默认 Colima 卷最近核对已满，专用测试 VM 已停止、任务容器已回收；不要为本任务清理其他项目资产。服务器 SSH 排障按用户要求仍暂停。

其他缺口仍在模块索引：跨根团队快照恢复、Wiki 编译检索、局部批注修订、自动热修评测/发布/续跑、跨机器信任与生产 SSO。README 保留唯一上手路径，`docs/source/` 不改写；凭据、会话库、私有回执、草稿和导出的包不提交。
