# CrewOS 飞书数字战队平台 · 原型交互与组件拆解规范

> **第 01 册（共 4 册）· 原型交互与全量组件拆解规范**  
> 覆盖业务主 Bot 与管理员造队/运维管家 Bot 双入口、常驻业务群 × 话题 Thread 隔离、引导式造队试跑、线上报错自动 Notify 自愈、唯一飞书云文档及 Web 指挥台


| 规范维度 | 说明 |
| --- | --- |
| **套件组成** | 第 01 册：原型交互与组件拆解规范 ／ 第 02 册：技术架构与施工图深度拆解 ／ 第 03 册：核心流程路线与代码实现规范 ／ 第 04 册：角色本体规范与标杆团队包全量样板 |
| **交互核心范式** | 飞书/Lark 双机器人分流（业务交付主 Bot + 管理员造队与告警自愈管家 Bot）+ 常驻业务群 × 话题 Thread 项目隔离 + 唯一飞书文档块级乐观锁与画板协同 |
| **内嵌视觉资产** | 原型图 01（双入口工作台）、原型图 02（唯一文档与画板协同）、原型图 03（Web 指挥台）、原型图 04（memory-wiki 与评测工坊）、交互路线图 05、造队与自愈全景图 09 |
| **组件覆盖范围** | 飞书业务端组件 14 个（C-00 ～ C-13）+ 管理员造队与运维自愈组件 4 个（A-01 ～ A-04）+ Web 指挥台与工坊组件 12 个（W-01 ～ W-12），共计 30 个标准组件 |


---

## 1. 整体原型设计与全局交互说明

CrewOS 采用「飞书/Lark 双入口承载日常业务协同与实时运维造队、Web 指挥台承载全景监控与可视化资产打磨」的同源架构。所有入口共享同一套 SQLite (WAL) 状态存储与单调递增事件流（seq），任何一端触发审批、角色本体微调或异常热修，全端在毫秒级内同步生效。


> **💡 全局交互五大设计准则**
> 1. 业务与管控双 Bot 入口分离：面向全员日常业务交付仅部署 1 个「数字战队中枢」主 Bot（通过卡片 Header 动态切换各角色分身）；面向系统管理员与团队创建者提供专属「运维与造队管家 Bot」，专职负责对话式引导造队、角色本体实时微调与线上报错自动 Notify 自愈，权限边界物理隔离。
> 2. 常驻业务群沉淀资产，独立话题（Thread）承载项目：群按部门职能常设，每次提需求自动开启独立飞书话题（root_id），过程卡片 100% 收敛于话题内；仅大型跨部门项目支持一键升级为独立专项群。
> 3. 管控指令 0ms 零费用直达：输入 /status、/budget、/stop、/help 由网关前置拦截器直读 SQLite 毫秒级回执，消耗 0 Token。
> 4. 引导式造队与双栖零内核侵入微调：无论是线上跟管家 Bot 对话，还是在本地用 Coding Agent 调整团队，均通过启发式引导话术与自动化 Eval 持续迭代角色本体资产，冻结平台内核一行不动。
> 5. 模型提议、人类拍板、确定性流转：人类仅在高杠杆关口与热修确认卡点击决策，日常礼貌语自动静默忽略。


### 1.1 飞书端：业务主 Bot 角色分身 + 管理员管家 Bot 双入口 × 话题 Thread 原型


![图 1-1：飞书双入口协作原型（左：常驻业务群与管理员管家 Bot 双入口；中：主群时间线与 0ms 斜杠回执；右：话题 Thread 角色分身卡片流）](./assets/01-feishu-workspace-prototype.png)

*图 1-1：飞书双入口协作原型（左：常驻业务群与管理员管家 Bot 双入口；中：主群时间线与 0ms 斜杠回执；右：话题 Thread 角色分身卡片流）*

- **左栏（双机器人清晰分流）：**上方为业务主 Bot 值守的部门常驻群；下方为独立的「运维与造队管家 Bot」私聊及 `#AI平台线上值班群`，专门承载新团队搭建向导、线上预算/模型/角色 Wiki 实时微调，以及接收线上异常自动聚合 Notify 告警。
- **中栏（主群时间线零刷屏 + 0ms 斜杠管控）：**成员在主群发送带截图、Excel 或 PDF 的需求（C-01）后，主群仅保留唯一一张「话题入口摘要卡（C-02）」展示值班角色与实时账单；输入 `/status /budget /stop` 0ms 零费用直返。
- **右栏（话题 Thread 隔离协作流）：**进入右侧话题（C-03）后，各角色本体（C-04）在各自物理独立的私有草稿空间与知识库支撑下，依次完成立项确认（C-05）、最多 3 题单选澄清（C-06）、单卡流式进度汇报（C-07）、中途插话引导（C-08）及带考题沉淀复选框的验收关口（C-09）。
- **精准点名角色本体的三种交互手势：**① 消息带 `#角色名` 标签 0 Token 直达；② 点击角色卡片底部「追问该角色」按钮；③ 自然语言由快车道路由自动匹配。

### 1.2 飞书云文档：唯一链接块级乐观锁演进、画板制图与划词批注协同原型


![图 1-2：飞书云文档协同原型（左：唯一 URL 块级增量替换与原生画板图表；中：划词评论流；右：批注采纳卡与乐观锁冲突保护卡）](./assets/02-feishu-doc-collab-prototype.png)

*图 1-2：飞书云文档协同原型（左：唯一 URL 块级增量替换与原生画板图表；中：划词评论流；右：批注采纳卡与乐观锁冲突保护卡）*

- **终身唯一文档链接与结构化画板图表（C-10）：**底层复用 `feishu-docx-engine` 按『二级标题#出现序号』先删旧块再原位插新块，未变动章节零 API 调用、100% 保住原有批注；架构与数据图由模型输出 Mermaid / Vega-Lite 经 `@larksuite/cli` 按哈希幂等渲染为飞书高清画板。
- **划词批注汇聚采纳与人工手改乐观锁保护（C-11 ～ C-13）：**划词评论汇聚至话题采纳卡（C-12），经负责人勾选后仅对目标章节执行物理切片修订并自动回帖；若远端 `revision_id` 因人工手改发生变化，立即弹乐观锁冲突卡（C-13）支持一键 `pull/merge` 合并。

### 1.3 Web 全景指挥台：分车道水位、双维账单红线与持久化书签 DAG 原型


![图 1-3：Web 全景指挥台原型（W-01 导航栏、W-02 分车道水位、W-03 四列看板、W-04 角色栏、W-05 书签 DAG、W-06 Diff、W-07 隔离预览、W-12 账单与 Span Trace）](./assets/03-web-workbench-prototype.png)

*图 1-3：Web 全景指挥台原型（W-01 导航栏、W-02 分车道水位、W-03 四列看板、W-04 角色栏、W-05 书签 DAG、W-06 Diff、W-07 隔离预览、W-12 账单与 Span Trace）*

- **分车道并发监控与静置低耗推送（W-01 / W-02）：**实时展示三车道并发池、容器沙箱池与 CC Switch 模型通道健康度；采用单调 `seq` 游标增量 SSE 连接，页面静置 CPU 低于 1%。
- **真金白银账单红线与毫秒级 Span Trace（W-05 / W-12）：**直观展示单步与整项目美元账单红线（80% 预警、100% 自动熔断），支持下钻排查每步毫秒级耗时与 Prompt Cache 缓存命中率。

### 1.4 角色本体 memory-wiki 知识库与 Promptfoo 评测发版工坊原型


![图 1-4：角色本体知识库与战队工坊原型（左 W-08：OpenClaw memory-wiki 角色独立知识库；右 W-09～W-11：ACP 绑定、Promptfoo 矩阵与防误点发版锁）](./assets/04-crew-studio-wiki-prototype.png)

*图 1-4：角色本体知识库与战队工坊原型（左 W-08：OpenClaw memory-wiki 角色独立知识库；右 W-09～W-11：ACP 绑定、Promptfoo 矩阵与防误点发版锁）*

- **角色专属编译型知识库（W-08）：**启用 OpenClaw `memory-wiki`（`vault.scope='agent'`），在线管理各角色独立的 `WIKI.md`、`index.md`、结构化 Claim、`contradictions.md` 矛盾体检及 `human` 置顶铁律块。
- **Promptfoo 回归评测与防误点发版硬锁（W-09 ～ W-11）：**可视化配置内置引擎或 `ACP`（Codex / Claude / Hermes Profile），未跑通全绿评测或含空壳 Skill 时物理锁死发版按钮。

### 1.5 管理员与造队管家 Bot：CrewForge 四步造队、双栖调本体与报错 Notify 自愈原型


![图 1-5：CrewForge 四步快速造队方法论、双栖零内核侵入微调与线上异常自动 Notify 自愈闭环原型（A-01 ～ A-04）](./assets/09-crewforge-and-ops-loop.png)

*图 1-5：CrewForge 四步快速造队方法论、双栖零内核侵入微调与线上异常自动 Notify 自愈闭环原型（A-01 ～ A-04）*

- **四步引导式快速造队（A-01 → A-02）：**使用者只需说出业务设想，管家 Bot（或本地装有 `crew-forge` 元技能的 Coding Agent）按『① GitHub 高星标杆拆解 → ② 按开放协议标准搭建（A-01）→ ③ 自动化 Eval 调试 + 启发式话术引导用户试跑（A-02）→ ④ 个性化微调定型』四步闭环生成专属战队包，并可一键导出供他人 100% 复现的纯净压缩包。
- **线上/本地双栖持续微调角色本体（A-03）：**在日常使用中，用户可随时跟飞书管家 Bot 对话或用本地 Coding Agent 交互调整角色人设、技能、工作流与专属 Wiki，所有改动受内核围栏保护只改角色本体不动平台内核，跑通冒烟评测后点 A-03 一键热更生效。
- **线上报错自动 Notify 分级聚合与一键热修自愈（A-04）：**线上发生校验阻断、API 报错或预算熔断时，自动按故障指纹做 10 分钟滑窗去重防刷屏推送至管家 Bot 与运维值班群，同步抓取 Span 黑匣子唤醒诊断 Agent 拟定本体修复补丁，管理员在手机飞书点一下 `[批准热修补丁 + 自动续跑 + 存为考题]` 即当场闭环修复。

### 1.6 全局交互路线图与主干/支线交互说明


![图 1-6：CrewOS 全局人机交互路线图（主干项目交付闭环 + 管控/纠偏/评测自进化支线）](./assets/05-interaction-route-map.png)

*图 1-6：CrewOS 全局人机交互路线图（主干项目交付闭环 + 管控/纠偏/评测自进化支线）*


#### （1）主干项目交付路线（4 个高杠杆人工拍板点）

- **步骤 ① 业务群提需求（C-01）：**用户在常驻业务群发送指令与多模态附件，入站管线 SHA256 判重后经 `markitdown` 零费用提取文档表格结构并生成图片文字档案。
- **步骤 ② 开启话题与极简澄清（C-02 ～ C-06）：**主群留唯一摘要卡，话题内发立项卡或最多 3 题预选推荐项的单选题表单卡，一键提交唤醒 `pi-durable` 状态机。
- **步骤 ③ 多角色独立空间接力生产（C-07）：**各角色在各自独立的 `roles/<roleId>/scratch/` 私有桌面与专属 `memory-wiki` 支撑下接力执行，常规走内置引擎、重编码与自进化走 `ACP`（Codex / Claude / Hermes）。
- **步骤 ④ 纯函数硬校验与异构评审：**先过零副作用 `PureValidator` 硬检，再开隔离会话交异构模型挑刺。
- **步骤 ⑤ 唯一飞书文档协同审稿（C-10 ～ C-13）：**经幂等 Hook 块级更新唯一飞书文档并渲染高清画板图，勾选划词批注触发物理切片局部修订。
- **步骤 ⑥ 验收归档与双飞轮沉淀（C-09）：**点击验收归档，新规矩编译入对应角色 `memory-wiki`，典型打回与线上故障样本自动沉淀入 `Promptfoo` 回归题库。

#### （2）四条运行与演进支线

- **支线 A · 0ms 斜杠管控与快车道旁路问答：**`/status /budget /stop` 网关同步直返；话题内普通咨询走 20 并发快车道只读秒回。
- **支线 B · 运行中插话纠偏（Live Steer）与账单红线熔断：**中途补充经 C-08 确认后实时注入；单步或累计费用达 80% 预警、100% 熔断挂起。
- **支线 C · 管理员实时热调与线上故障 Notify 自愈：**通过管家 Bot 对话热调群预算、备用模型路由与角色置顶 Wiki 规则；线上报错主动推送 A-04 卡片支持一键热修续跑。
- **支线 D · CrewForge 引导式造队与开放生态复现：**通过四步法与引导话术陪用户打磨专属团队，经 `npx crewpack pack / doctor / install` 实现跨机器零门槛复现。

---

## 2. 原型全量组件拆解规范（共 30 个实施单元）

以下将原型图中的全部 30 个组件（飞书业务端 C-00 ～ C-13 共 14 个、管理员造队与自愈端 A-01 ～ A-04 共 4 个、Web 端 W-01 ～ W-12 共 12 个）逐一拆解到载体、字段契约、状态机与安全边界。


### 2.1 全量 30 个组件总览索引表


| 编号 | 组件名称 | 所属端 | 技术载体 | 核心绑定接口 / 事件回调 |
| --- | --- | --- | --- | --- |
| **C-00** | 新业务群入群绑定初始化卡 | 飞书业务群 | CardKit Schema 2.0 Form 卡片 | Event: bot.added_v1 / action: channel_bind |
| **C-01** | 需求多模态入口与斜杠指令气泡 | 飞书群/话题 | 原生消息 (text/post/image/file/audio) | WS: im.message.receive_v1 (前置拦截 ^/) |
| **C-02** | 主群话题入口摘要卡 | 飞书业务群 | CardKit V2 阶段与账单摘要卡 | cardkit.v1.card.update (低频阶段同步) |
| **C-03** | 飞书话题协作流容器 | 飞书话题 | Thread 消息流 (reply_in_thread=true) | 复合键 (feishu_chat_id, feishu_root_id) |
| **C-04** | 虚拟角色分身卡片头部栏 | 飞书卡片通用 | CardKit Header + 角色头像/色标/引擎标 | 映射 OpenClaw agents.entries.identity |
| **C-05** | 项目立项确认与升群卡 | 飞书话题 | CardKit V2 交互按钮卡 | action: kickoff_confirm \| upgrade_dedicated_chat |
| **C-06** | 结构化澄清单选题表单卡 | 飞书话题 | CardKit Schema 2.0 Form 容器 | action: clarify_submit -> pi-durable Signal |
| **C-07** | 单卡原位流式进度与缓存监控卡 | 飞书话题 | CardKit Streaming 卡片 (自动降级 Patch) | cardElement.content / action: step_abort |
| **C-08** | 运行中插话纠偏确认卡 | 飞书话题 | CardKit V2 双动作决策卡 | action: steer_now \| steer_next_stage |
| **C-09** | 阶段验收与考题沉淀关口卡 | 飞书话题 | CardKit V2 审批 + 复选框表单卡 | action: gate_approve \| gate_reject (+save_eval) |
| **C-10** | 唯一飞书云文档与画板画布 | 飞书云文档 | feishu-docx-engine + @larksuite/cli 画板 | docx 块级删旧插新 + Mermaid/Vega 画板渲染 |
| **C-11** | 飞书文档划词评论锚点与回帖 | 飞书云文档 | Docx 原生划词评论流 + 机器人回帖 | drive.v1.fileComment.list / reply |
| **C-12** | 文档批注汇聚勾选采纳卡 | 飞书话题 | CardKit Schema 2.0 多选表单卡 | action: doc_comments_apply \| doc_comments_skip |
| **C-13** | 远端人工手改乐观锁冲突决策卡 | 飞书话题 | CardKit V2 冲突保护选择卡 | action: doc_conflict_pull_merge \| backup_overwrite |
| **A-01** | GitHub 标杆拆解与标准搭建交付卡 | 管家 Bot | CardKit V2 拓扑预览与试跑入口卡 | action: forge_accept_scaffold \| forge_reselect_repo |
| **A-02** | 自动化调试与启发式引导试跑卡 | 管家 Bot | CardKit Schema 2.0 引导对比选择卡 | action: forge_run_sample \| forge_choose_preference |
| **A-03** | 角色本体交互微调 Diff 与热更新卡 | 管家 Bot | CardKit V2 本体 Diff + 围栏校验卡 | action: ontology_hot_apply \| crewpack_export_zip |
| **A-04** | 线上异常分级 Notify 与一键自愈卡 | 管家 Bot/值班群 | CardKit V2 指纹聚合红卡 + 补丁按钮 | action: incident_apply_hotfix \| incident_view_trace |
| **W-01** | 全局导航与业务群切换栏 | Web 指挥台 | React TopBar + SSE 连接状态灯 | GET /api/channels & Feishu OAuth SSO |
| **W-02** | 分车道水位与模型网关监控条 | Web 指挥台 | React 实时胶囊指标条 | SSE /api/stream?sinceSeq=... (lane_metrics) |
| **W-03** | 四列业务项目实时看板 | Web 指挥台 | React 四列状态分组卡片流 | GET /api/projects?chatId=... |
| **W-04** | 底部角色本体 Profile 船坞 | Web 指挥台 | React 常驻底部角色状态栏 | GET /api/agents/status (联动打开 W-08) |
| **W-05** | 持久化步骤书签 DAG 拓扑画布 | Web 项目详情 | React Flow 有向图组件 | GET /api/projects/:id/dag |
| **W-06** | 产物快照阅读与逐行 Diff 抽屉 | Web 项目详情 | Monaco DiffViewer + 来源账本浮窗 | GET /api/projects/:id/artifacts/:aid/diff |
| **W-07** | 双端口 CSP 防 XSS 隔离预览窗 | Web 项目详情 | 独立端口 :4871 Sandbox iframe | GET http://127.0.0.1:4871/p/:pid/... |
| **W-08** | 角色专属 memory-wiki 浏览器 | Web 战队工坊 | Vault 目录树 + Claim/矛盾体检视图 | RPC wiki.overview / wiki.get / wiki_lint |
| **W-09** | 声明式编排与 ACP 运行时绑定器 | Web 战队工坊 | YAML + 可视化节点双模配置器 | PUT /api/studio/drafts/:did |
| **W-10** | Promptfoo 双层裁判与红队矩阵 | Web 战队工坊 | 评测用例断言与得分对比表 | POST /api/studio/drafts/:did/eval |
| **W-11** | 反空壳质检与防误点发版门禁栏 | Web 战队工坊 | 门禁校验清单 + 锁哈希发版条 | POST /api/studio/drafts/:did/publish \| export |
| **W-12** | 双维预算红线与 Span Trace 面板 | Web 项目详情 | 账单阈值进度条 + OpenTelemetry 瀑布流 | GET /api/projects/:id/telemetry & PATCH /budget |


### 2.2 飞书/Lark 端交互与云文档组件详细拆解（C-00 ～ C-13）


#### C-00 · 新业务群入群绑定初始化卡（Channel Binding Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 机器人首次被拉入常驻业务群时自动弹出的 Schema 2.0 配置卡片：提供已上架战队包下拉选择框、群常驻业务背景输入框、单项目默认美元预算上限输入框与保存按钮。 |
| **核心数据契约** | chat_id, feishu_domain ('feishu'\|'lark'), inviter_union_id, active_packs: Array<{ id, name, hash }>, default_budget_usd (默认 2.00), channel_context。 |
| **状态流转枚举** | UNBOUND（待配置；未提交前若有人直接发需求则以系统默认基础包兜底） → BOUND_ACTIVE（配置已落库，卡片折叠为常驻群配置回执）。 |
| **交互规则与安全边界** | 监听 im.chat.member.bot.added_v1 自动触发；仅允许拉群人、群主或系统管理员提交修改；支持随时通过 `/bind` 指令重新唤出该卡片切换默认战队。 |


#### C-01 · 需求多模态入口与 0ms 斜杠指令气泡


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 飞书群聊或话题内的用户原始入站消息，兼容文本、富文本图文（post）、图片、Excel/CSV/PDF/Word 文件、语音及合并转发消息树，同时识别以 `/` 开头的系统管控指令。 |
| **核心数据契约** | message_id (幂等去重键), chat_id, root_id (string\|null), sender_union_id, raw_text, slash_cmd ('/status'\|'/budget'\|'/stop'\|'/help'\|null), role_tag ('#角色名'\|null), attachments[]。 |
| **状态流转枚举** | SLASH_FAST_RETURNED（命中斜杠指令 0ms 直返） \| MEDIA_PARSED（附件哈希去重提取完毕） \| DISPATCHED（进入快车道意图路由） \| ACK_IGNORED（纯礼貌语静默归档）。 |
| **交互规则与安全边界** | 网关入口第一行匹配 `^/(status\|budget\|stop\|help)(\s\|$)`：直接查询 SQLite 或调用 `@openclaw/gateway-client` 的 `chat.abort` 中断在途任务，0 Token 毫秒级回复；普通消息单附件上限 30MB，按文件 SHA256 全局复用解析缓存。 |


#### C-02 · 主群话题入口摘要卡（Thread Entry Summary Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 常驻业务群主时间线上每个项目唯一的轻量锚点卡片，展示项目编号、标题、当前阶段胶囊、当前执行角色本体、实时累计账单与 3 个快捷跳转按钮。 |
| **核心数据契约** | project_id, title, stage_label, active_role_badge, spent_usd, budget_limit_usd, thread_reply_count, thread_applink, feishu_doc_url, workbench_url。 |
| **状态流转枚举** | KICKOFF_PENDING（蓝框） → RUNNING（绿框） → GATE_WAITING（橙框提醒拍板） → BUDGET_PAUSED（红框预算熔断） → COMPLETED（灰绿归档）。 |
| **交互规则与安全边界** | 仅在工作流跨越阶段边界、触发预算预警或完结归档时低频更新该卡片，绝不在流式生成期间高频闪烁主群时间线。 |


#### C-03 · 飞书话题协作流容器（Thread Stream & Dedicated Chat Escalation）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 依托飞书原生 `reply_in_thread: true` 构建的单项目隔离消息容器，承载该项目全生命周期的角色分身卡片与成员旁路讨论。 |
| **核心数据契约** | feishu_chat_id, feishu_root_id (话题根消息 ID), feishu_thread_id (omt_xxx), project_id, is_dedicated_chat (boolean), workspace_dir。 |
| **状态流转枚举** | ACTIVE_THREAD（常驻群话题内闭环） \| ESCALATED_DEDICATED_CHAT（已升级为跨部门独立专项群） \| ARCHIVED_CLOSED（已结项只读）。 |
| **交互规则与安全边界** | SQLite 项目表采用复合唯一索引 `UNIQUE(feishu_chat_id, feishu_root_id)`，允许同一常驻业务群并发运行任意多个独立话题项目；当用户在 C-05 点击「升级为跨部门独立专项群」时，系统自动拉群并将后续消息路由至新群。 |


#### C-04 · 虚拟角色分身卡片头部栏（Virtual Persona Header）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 所有业务卡片统一复用的顶部角色身份栏，利用鲜明色标、专属职业头像、角色姓名与引擎徽章在同一机器人下塑造清晰的多专家协作感。 |
| **核心数据契约** | agent_id, display_name (如 '系统方案架构师 · 林深'), avatar_img_key, template_color ('blue'\|'turquoise'\|'purple'\|'green'\|'orange'\|'red'), runtime_label ('OpenClaw'\|'ACP:Codex'\|'ACP:Hermes')。 |
| **状态流转枚举** | 纯展示子组件，随当前发言的 OpenClaw `agentId` 动态渲染。 |
| **交互规则与安全边界** | 服务启动时自动读取各角色 `IDENTITY.md` 声明的头像文件上传至对应飞书/Lark 域名换取 `image_key` 缓存在本地 SQLite，跨域名切换时自动重新映射。 |


#### C-05 · 项目立项确认与升群卡（Project Kickoff Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 总协调官完成需求与多模态附件初判后发出的首张决策卡：展示需求摘要、已提取附件清单、锁定战队包哈希、预计步骤链路与预算上限。 |
| **核心数据契约** | project_id, card_token (UUID 防重放), demand_summary, parsed_attachments[], pack_lock_id, planned_nodes[], budget_usd。 |
| **状态流转枚举** | WAITING_CONFIRM → CONFIRMED_RUNNING（收起按钮并固化确认人与时间戳） → UPGRADED_TO_GROUP → CANCELLED。 |
| **交互规则与安全边界** | 按钮回调在 2 秒内返回 Toast 并通过 `pi-durable` Signal 原子唤醒项目流；非发起人且非管理员点击时礼貌拦截。 |


#### C-06 · 结构化澄清单选题表单卡（Clarify Form Card V2）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 基于飞书卡片 Schema 2.0 `form` 容器构建的高效边界确认问卷：严格限制最多 3 道单选题（每题预选推荐项）+ 1 个自由补充输入框。 |
| **核心数据契约** | project_id, signal_id, card_token, round (1..2, 硬上限 2 轮), questions: Array<{ key, title, reason, options: string[], default_option: string }>, extra_note。 |
| **状态流转枚举** | OPEN_FORM（默认勾选推荐项，支持一键提交） → SUBMITTED_LOCKED（回显所选结果并唤醒编排器） → STALE_EXPIRED。 |
| **交互规则与安全边界** | 提交结果原子写入项目公共事实黑板 `project-board.json`，同项目澄清轮次超过 2 轮时编排器强制收敛进入执行阶段，禁止无限反问。 |


#### C-07 · 单卡原位流式进度与缓存监控卡（Streaming Progress Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 单个角色步骤执行期间唯一发送的实时状态卡，流式展示当前工具动作、已用耗时、本步折算费用、Prompt Cache 命中率及中断按钮。 |
| **核心数据契约** | project_id, node_id, cardkit_id, seq_num, step_progress ('步骤 2/5'), activity_line, steered_tips[], cost_usd, cache_hit_pct。 |
| **状态流转枚举** | LANE_QUEUED（显示前方排队位次） → STREAMING_ACTIVE（0.8~1.2s 节流流式更新） → STEP_DONE（定格耗时与费用） → ABORTED / ERROR_PAUSED。 |
| **交互规则与安全边界** | 优先调用 `cardkit.v1.cardElement.content` 流式更新；若租户未授予 CardKit 权限则自动降级为 1.8s 合并节流的 `im.v1.message.patch`；点击「中断本步」立即调用 OpenClaw `chat.abort`。 |


#### C-08 · 运行中插话纠偏确认卡（Live Steer Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 当负责人在角色干活中途发出纠偏或补充条件时弹出的分流确认卡，防止将群内随口讨论误注入正在编码的上下文。 |
| **核心数据契约** | project_id, active_node_id, target_agent_id, card_token, raw_message, sender_name。 |
| **状态流转枚举** | WAITING_STEER_CHOICE → INJECTED_IN_TURN（已实时塞入当前角色轮次） → SAVED_FOR_NEXT（当前步已收尾，存入后续必读约束） → IGNORED。 |
| **交互规则与安全边界** | 点击「立即注入」时若目标角色仍在运行，通过 OpenClaw 会话控制接口在下一工具返回边界注入；若刚执行完毕则如实回写卡片状态并转入下一节点上下文。 |


#### C-09 · 阶段验收与考题沉淀关口卡（Gate & Eval Capture Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 里程碑或交付前挂起项目的审批卡：展示 `PureValidator` 硬检清单、异构评审得分、唯一飞书文档与隔离预览链接，并内置「打回时同步沉淀为 Promptfoo 考题」复选框。 |
| **核心数据契约** | project_id, gate_id, card_token, is_release_gate (boolean), validator_results[], critic_score, doc_url, preview_url, capture_as_eval (checkbox, 默认勾选)。 |
| **状态流转枚举** | WAITING_APPROVAL → APPROVED_NEXT → REJECTED_REWORK（若勾选沉淀考题，自动写入 eval_candidates 表并生成 YAML 回归测试草稿）。 |
| **交互规则与安全边界** | 凡标记 `is_release_gate: true` 的上线/外发节点，强制要求项目发起人或管理员真人点击放行，严禁任何自动模式跳过。 |


#### C-10 · 唯一飞书云文档与结构化画板画布（Docx & Board Canvas）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 与文档型产物终身 1:1 绑定的飞书云文档：正文由 `feishu-docx-engine` 执行块级乐观锁增量替换，流程图/架构图/统计图由 `@larksuite/cli` 渲染为高清画板或原生图片块。 |
| **核心数据契约** | project_id, artifact_id, feishu_doc_id, last_revision_id, section_snapshots: Array<{ anchor_key, sha256, block_ids[] }>, diagram_hashes: Record<string, string>。 |
| **状态流转枚举** | INITIAL_CREATED → INCREMENTAL_PATCHED → CONFLICT_PROTECTED（远端有手改暂停） → ARCHIVED。 |
| **交互规则与安全边界** | 严格执行『先按旧 block_ids 批量删除变更章节旧块，再在原索引位插入新块』，杜绝内容重复追加；画板与配图按 `diagram_sha256` 幂等跳过未变图表，断网重跑绝不产生重复图块。 |


#### C-11 · 飞书文档划词评论锚点与自动回帖（Anchored Comment Stream）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 监听并解析用户在飞书云文档正文划词留下的评论锚点，在局部修订落盘同步后自动在同一条评论线程下回复处理结果。 |
| **核心数据契约** | feishu_doc_id, comment_id, quote_text, anchored_anchor_key, commenter_union_id, reply_text, is_solved。 |
| **状态流转枚举** | CAPTURED → PENDING_TRIAGE（已汇总进 C-12） → REPLIED_CLOSED \| SKIPPED。 |
| **交互规则与安全边界** | 按 `comment_id` 幂等追踪，已解决或已由机器人回帖闭环的批注不再重复推送。 |


#### C-12 · 文档批注汇聚勾选采纳卡（Comment Triage Form Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 发在项目话题内的多选表单卡：集中呈现飞书文档上的未处理划词评论、建议负责修订的角色及下游受波及节点预览。 |
| **核心数据契约** | project_id, feishu_doc_id, card_token, comments: Array<{ id, author, quote, content, target_agent, affected_nodes[] }>, save_to_eval_checkbox。 |
| **状态流转枚举** | WAITING_SELECTION（负责人本人的批注默认勾选，旁人建议默认不勾选） → SURGERY_RUNNING → COMPLETED。 |
| **交互规则与安全边界** | 守住权限红线：文档评论区全员可提意见，但只有项目负责人在本卡勾选确认的条目才会真正改动正式产物。 |


#### C-13 · 远端人工手改乐观锁冲突决策卡（Optimistic Lock Conflict Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 当同步引擎检测到飞书云文档远端 `revision_id` 大于上次同步记录（说明有人刚直接在文档里手敲改了字）时自动弹出的保护卡。 |
| **核心数据契约** | project_id, artifact_id, feishu_doc_id, local_base_rev, remote_current_rev, card_token。 |
| **状态流转枚举** | CONFLICT_PAUSED → PULLED_AND_MERGED（调用 feishu-docx-engine pull/diff 将人工手改并回本地工作区再同步） \| BACKUP_AND_OVERWRITTEN（将远端手改版另存快照后写入新版）。 |
| **交互规则与安全边界** | 彻底消灭静默吞掉人工心血或因锁冲突直接令任务报错崩溃的两难问题。 |


### 2.3 管理员与造队管家 Bot 组件详细拆解（A-01 ～ A-04）


#### A-01 · GitHub 标杆拆解与标准搭建交付卡（GitHub Deconstruct & Scaffold Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 管家 Bot 完成用户业务需求分析与 GitHub 高星标杆仓库逆向拆解后推送的卡片：展示参考的开源仓库、提炼出的多角色拓扑、非空壳技能列表、Workflow 草案及一键进入引导试跑按钮。 |
| **核心数据契约** | session_id, draft_pack_id, reference_repos: Array<{ repo, stars, extracted_patterns }>, roles_summary[], skills_count, environment_contract, card_token。 |
| **状态流转枚举** | SCAFFOLD_GENERATED（已生成标准目录并通过反空壳静态质检） → ACCEPTED_FOR_TRIAL（进入引导试跑阶段） \| RESELECTING_REPO（换标杆重拆）。 |
| **交互规则与安全边界** | 自动调用 `npx crewpack init` 创建符合三层物理隔离规范的草稿包，所有文件严格落在 `crews/<draft_pack_id>/` 目录内，零平台内核改动。 |


#### A-02 · 自动化调试与启发式引导试跑卡（Guided Eval & Co-Pilot Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 在初版团队包交付后，管家 Bot 用于主动降低用户冷启动门槛的启发式引导卡片：提供 2 个贴合场景的具象试跑样例按钮、展示后台 Promptfoo 自动调试反馈，并以通俗二选一对比话术收集用户的个性化口径偏好。 |
| **核心数据契约** | draft_pack_id, round_index, sample_cases: Array<{ label, sample_demand }>, auto_eval_summary, preference_question: { prompt_text, option_a, option_b }, card_token。 |
| **状态流转枚举** | GUIDING_SAMPLE_RUN → COLLECTING_PREFERENCE（用户点选偏好或上传历史样本） → CALIBRATED_GREEN（调试收敛通过）。 |
| **交互规则与安全边界** | 避免向业务使用者暴露底层报错栈，自动将用户的每一次试跑反馈转化为角色 `SOUL.md / SKILL.md / wiki` 的增量规则及 `evals/promptfooconfig.yaml` 中的专属黄金考题。 |


#### A-03 · 角色本体交互微调 Diff 与热更新卡（Ontology Hot-Tune Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 当管理员或团队所有者在对话中提出微调要求（调角色人设、改审批阈值、补 Wiki 铁律、调群预算或模型路由）时生成的变更预览与安全门禁确认卡。 |
| **核心数据契约** | commit_id, pack_id, touched_files[], diff_preview_md, kernel_fence_ok (必须为 true), smoke_eval_score, card_token。 |
| **状态流转枚举** | PREVIEW_WAITING_APPROVAL → HOT_APPLIED_ONLINE（热更新立即生效，支持一键回滚至上一 commit_id） \| EXPORTED_CLEAN_ZIP（导出纯净可复现 .crew.zip）。 |
| **交互规则与安全边界** | 硬性门禁：仅当 `OntologyFence` 校验确认修改文件 100% 位于角色本体目录（0 内核文件触碰）且快速冒烟评测全绿时，才解锁「立即热更新生效」按钮；仅系统管理员或该战队创建者有权点击。 |


#### A-04 · 线上异常分级 Notify 与一键自愈卡（Incident Notify & Auto-Heal Card）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 主动推送至管理员私聊或 `#AI平台线上值班群` 的防刷屏聚合告警卡片：展示故障级别（P0/P1/P2）、10 分钟滑窗内累计触发次数、Span 黑匣子根因摘要，以及由诊断 Agent 拟定并实测通过的热修补丁一键应用按钮。 |
| **核心数据契约** | fingerprint, severity ('P0'\|'P1'\|'P2'), occurrence_count, sample_project_id, failed_node_id, root_cause_summary, proposed_ontology_patch, card_token。 |
| **状态流转枚举** | TRANSIENT_AUTO_HEALED（瞬态限流/沙箱异常已自动切备用通道恢复，仅通知免操作） \| PATCH_READY_WAITING_ADMIN（已生成角色/技能修复补丁待批） → HOTFIXED_AND_RESUMED（已打补丁、自动续跑挂起项目并写入回归题库）。 |
| **交互规则与安全边界** | 同一 `fingerprint` 在 10 分钟窗口内仅发 1 张卡片并原位递增次数，彻底杜绝告警风暴；点击批准热修同样受 `OntologyFence` 守卫，严禁自动修改平台内核源码。 |


### 2.4 Web 全景指挥台与战队工坊组件详细拆解（W-01 ～ W-12）


#### W-01 · 全局导航与业务群切换栏（TopBar & Channel Switcher）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | Web 控制台顶部深色常驻栏：包含业务群切换下拉框、当前绑定战队包标识、增量 SSE 实时连接与静置 CPU 状态指示灯、新建项目按钮及飞书/Lark SSO 登录信息。 |
| **核心数据契约** | active_chat_id, channels[], sse_cursor_seq, current_user: { union_id, name, is_admin }。 |
| **状态流转枚举** | SSO_AUTHENTICATED \| RECONNECTING_SSE（携带 Last-Event-ID 自动补齐断线期间增量事件） \| UNAUTHENTICATED。 |
| **交互规则与安全边界** | 切换业务群时局部刷新看板数据；页面切入浏览器后台标签页时自动暂停高频动画渲染，确保静置 CPU < 1%。 |


#### W-02 · 分车道并发水位与模型网关监控条（Lane & Model Proxy Strip）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 展示 Control/Chat 快车道（20）、Standard 常规道（10）、Heavy ACP 重装道（3）、Docker Socket Proxy 预热沙箱池及 CC Switch 模型供应商健康度的实时状态条。 |
| **核心数据契约** | lanes: Record<'control_chat'\|'standard'\|'heavy_acp', { active, limit, queued }>, sandbox_ready: number, provider_health: Array<{ name, status: 'up'\|'failover_open', latency_ms }>。 |
| **状态流转枚举** | ALL_GREEN \| QUEUED_BUSY（黄标提示排队数） \| PROVIDER_FAILOVER（提示某供应商触发 429 熔断已自动无缝切备用通道）。 |
| **交互规则与安全边界** | 仅在数值实际变化时由增量 SSE 推送差量 JSON，点击胶囊可展开查看占用槽位的项目及一键中断入口。 |


#### W-03 · 四列业务项目实时看板（4-Column Project Kanban）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 指挥台左侧核心视图：按「1. 澄清/立项」「2. 执行中」「3. 待关口拍板」「4. 已验收归档」四列展示当前业务群下所有话题项目卡片，含实时账单进度微条。 |
| **核心数据契约** | columns: Record<'intake'\|'running'\|'waiting_gate'\|'completed', ProjectCardSummary[]>。 |
| **状态流转枚举** | DEFAULT \| SELECTED_ACTIVE \| BUDGET_WARNING（黄边 80% 预警） \| CIRCUIT_BROKEN（红边预算或异常停机）。 |
| **交互规则与安全边界** | 支持按项目号、发起人、状态筛选，提供一键跳转对应飞书话题 AppLink 与唯一飞书云文档链接。 |


#### W-04 · 底部角色本体 Profile 船坞（Agent Profile Dock）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 底部常驻角色矩阵栏：排列当前战队全部 OpenClaw 角色本体的彩色徽章、运行状态、绑定的引擎类型（Native / ACP）及各自 `memory-wiki` 已编译页数。 |
| **核心数据契约** | agents: Array<{ agent_id, name, color, runtime_kind, busy_project_id: string\|null, wiki_pages: number, wiki_contradictions: number }>。 |
| **状态流转枚举** | IDLE \| EXECUTING（绿框呼吸态） \| WIKI_NEEDS_REVIEW（右上角提示存在待核验矛盾页）。 |
| **交互规则与安全边界** | 点击任意角色徽章即滑出 W-08 角色专属 `memory-wiki` 知识库与四件套配置抽屉。 |


#### W-05 · 持久化步骤书签 DAG 拓扑画布（pi-durable DAG Canvas）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 基于 React Flow 的有向工作流拓扑画布，实时标识每个节点的 `pi-durable` 书签状态、并行扇出分支、`PureValidator` 结果与脏节点重算范围。 |
| **核心数据契约** | nodes: Array<{ id, type, role_id, runtime, status: 'pending'\|'running'\|'checkpointed'\|'dirty'\|'failed', cost_usd, duration_ms }>, edges[]。 |
| **状态流转枚举** | 绿框（书签已落盘，重启秒跳） \| 蓝框脉冲（执行中） \| 橙框（受局部批注波及重算中） \| 红框（校验阻断）。 |
| **交互规则与安全边界** | 点击节点可下钻检视该步加载的 `SKILL.md` 回执、工具调用摘要、校验器逐项报告与单步重跑按钮。 |


#### W-06 · 产物快照阅读与逐行 Diff 抽屉（Artifact Diff & Provenance）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 提供任意两次产物修订快照的并排/行内对比视图，高亮渲染正文中的 `[ref:src_xx]` 来源引用锚点并支持一键回滚。 |
| **核心数据契约** | artifact_id, latest_rev, revisions[], diff_patch, source_refs: Array<{ ref_id, locator, excerpt }>。 |
| **状态流转枚举** | READ_MODE \| DIFF_MODE \| ROLLBACK_PENDING。 |
| **交互规则与安全边界** | 执行回滚时以追加新修订号方式恢复旧版内容（保留完整审计链），并联动 `feishu-docx-engine` 原位回退飞书云文档对应块。 |


#### W-07 · 双端口 CSP 防 XSS 隔离沙箱预览窗（Isolated Sandbox Previewer）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 专用于安全交互预览模型生成的全栈应用、可试玩 Demo 或交互式数据报表的隔离容器。 |
| **核心数据契约** | preview_origin ('http://127.0.0.1:4871'), project_id, container_lease_ttl_sec, health_ok: boolean。 |
| **状态流转枚举** | BOOTING → HEALTHY_SERVING → SLEEPING_IDLE（闲置 30 分钟自动休眠省资源，点击 1 秒唤醒）。 |
| **交互规则与安全边界** | 硬安全边界：预览服务运行在独立端口 `:4871`（与 `:4870` 指挥台物理不同源），响应头强制下发严格 `Content-Security-Policy`，外层 iframe 固定 `sandbox='allow-scripts allow-forms'`（严禁 `allow-same-origin` 读取主站 Cookie 与凭证），彻底封死模型生成代码的 XSS 跨站风险。 |


#### W-08 · 角色专属 memory-wiki 知识库浏览器（Agent Wiki Vault Explorer）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 对接 OpenClaw 内置 `memory-wiki` 插件网关接口（`wiki.overview / wiki.get`）的可视化知识库面板，按角色隔离展示 `WIKI.md`、`index.md`、`sources/`、`concepts/`、`entities/` 与 `reports/contradictions.md`。 |
| **核心数据契约** | agent_id, vault_path, index_digest, pages[], claims_summary, contradiction_count, stale_count。 |
| **状态流转枚举** | READONLY_ACTIVE_PACK \| DRAFT_EDITING \| COMPILING \| LINTING。 |
| **交互规则与安全边界** | 支持在线编辑 `<!-- openclaw:human:start -->` 人工置顶规则块、上传只读参考原件至 `sources/` 并一键触发 `openclaw wiki compile` 与 `wiki_lint`。 |


#### W-09 · 声明式编排与 ACP 多运行时绑定器（Crew & ACP Configurator）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 战队工坊配置器：可视化编排 `crew.yaml`、`workflow.yaml` 与 OpenClaw `agents.entries` 权限档位，为每个角色选择内置引擎或 `ACP`（Codex / Claude / Hermes Profile）。 |
| **核心数据契约** | draft_id, crew_yaml, workflow_yaml, openclaw_agents_json, static_check_errors[]。 |
| **状态流转枚举** | SCHEMA_VALID \| TOPOLOGY_ERROR（实时标红成环依赖、未知 Skill 或并行节点写目录冲突）。 |
| **交互规则与安全边界** | 静态校验器强制拦截任何试图修改冻结平台内核目录或给只读角色授予 `exec/write` 权限的违规配置。 |


#### W-10 · Promptfoo 双层裁判与红队评测矩阵（Promptfoo Eval Matrix）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 可视化运行并展示 `evals/promptfooconfig.yaml` 全量测试用例（含飞书打回沉淀的真实回归题与安全红队题）的对比成绩单。 |
| **核心数据契约** | eval_run_id, draft_pack_hash, cases: Array<{ id, desc, hard_assert_ok: boolean, rubric_score: number, cost_usd, latency_ms, fail_reason? }>。 |
| **状态流转枚举** | IDLE → EVAL_RUNNING → ALL_GREEN_PASSED \| FAILED_BLOCKED。 |
| **交互规则与安全边界** | 支持一键将飞书关口打回产生的新候选记录从 `eval_candidates` 审核转入正式 `promptfooconfig.yaml` 题库。 |


#### W-11 · 反空壳质检与防误点发版门禁栏（Anti-Hollow & Release Gate Bar）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 位于工坊底部的最终发布守门组件：汇总反空壳 Skill 质检结果、Promptfoo 通过状态、密钥脱敏扫描结果，并提供灰度/全量发布与导出 `.crew.zip` 按钮。 |
| **核心数据契约** | draft_pack_hash, last_passed_eval_hash, anti_hollow_passed: boolean, secret_scan_clean: boolean。 |
| **状态流转枚举** | LOCKED_DISABLED（凡未跑通评测、修改后未重跑导致 hash 不一致、存在空壳 Skill 或含敏感凭证时，发版按钮物理禁用并逐条列出阻塞项） → UNLOCKED_CONFIRM_MODAL（点击发版弹出二次影响范围确认框） → PUBLISHED。 |
| **交互规则与安全边界** | 彻底杜绝误点把半成品草稿或空壳角色包推上生产环境；新包发布后仅对新立项生效，在途项目继续使用创建时锁定的旧包快照。 |


#### W-12 · 双维预算红线与毫秒级 Span Trace 排查面板（Budget & Telemetry Panel）


| 拆解维度 | 实施规格明细 |
| --- | --- |
| **视觉形态与载体** | 面向团队主管的成本护栏与性能诊断面板：上方展示项目级与单步级美元预算水位及提额开关，下方以瀑布流展示 `@earendil-works/pi-telemetry` 采集的每步 Span 详情。 |
| **核心数据契约** | project_id, budget_limit_usd, step_limit_usd, spent_usd, spans: Array<{ span_id, node_id, agent_id, model, duration_ms, input_tok, cache_read_tok, output_tok, cost_usd, failover_count }>。 |
| **状态流转枚举** | WITHIN_BUDGET（蓝绿条） → WARN_80_PCT（黄条预警） → HALTED_100_PCT（红条熔断停机，主管点『临时提额 +$1.00 并续跑』即可原地恢复）。 |
| **交互规则与安全边界** | 一目了然定位慢节点、Prompt Cache 未命中根因或异常重试死循环，把每一分模型开销关进确定性笼子。 |
