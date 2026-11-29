# CrewOS 飞书数字战队平台 · 技术架构与施工图深度拆解

> **第 02 册（共 4 册）· 技术架构与施工蓝图深度拆解**  
> 覆盖十二项正交架构决策、开放可复现生态协议、角色三层物理隔离空间、双 Bot 与线上报错 Notify 自愈体系、12 表 SQLite WAL 模型及安全门禁


| 规范维度 | 说明 |
| --- | --- |
| **套件组成** | 第 01 册：原型交互与组件拆解规范 ／ 第 02 册：技术架构与施工图深度拆解 ／ 第 03 册：核心流程路线与代码实现规范 ／ 第 04 册：角色本体规范与标杆团队包全量样板 |
| **核心技术底座** | Node.js 24 LTS (TypeScript Strict + 原生 node:sqlite WAL) · OpenClaw Gateway SDK & memory-wiki · @earendil-works/pi-durable · ACP (Codex / Claude / Hermes) · CC Switch · feishu-docx-engine · Promptfoo |
| **架构核心原则** | 冻结平台内核 + 开放可复现角色本体生态 + 三层物理独立角色工作空间 + 双栖零内核侵入持续微调 + 线上异常自动 Notify 诊断自愈 |
| **内嵌视觉资产** | 技术架构施工图 06（五层全开源组装与双入口自进化施工全景图） |


---

## 1. 技术架构总纲与全开源底座组装选型

CrewOS 面向企业业务团队与开放创作者生态构建「确定性编排管权力、独立角色本体做生产、双重门禁控质量、管家自愈与双栖微调促演进」的数字战队协作底座。系统最大化组装复用成熟开源 SDK 与协议标准，自身收敛为十二项正交架构决策：


| 决策域 | 正式定型架构方案 | 核心工程收益 |
| --- | --- | --- |
| **1. 飞书双入口拓扑** | 业务交付主 Bot（常驻业务群 × 话题 Thread 隔离项目 + 0ms 斜杠管控）+ 管理员造队/运维管家 Bot 双通道分离 | 日常业务零刷屏，管理员实时热调、引导造队与故障接收拥有独立高权限通道 |
| **2. 多模态入站感知** | 文件 SHA256 全局缓存；微软 markitdown + PyMuPDF 零费用抽文档表格结构；轻量视觉模型一次看图建档 | 单项目多模态解析边际成本低于 $0.01，原生具备截图、Excel、PDF 与合并转发感知力 |
| **3. 话题级持久编排** | 基于 @earendil-works/pi-durable (SQLite WAL) 构建 DAG 状态机；PureValidator 纯函数校验与幂等 Hook 物理分离 | 进程重启 0ms 跳过已完成步骤，关口等待期零内存驻留，异常重试绝不重复发送通知或文档 |
| **4. 并发与账单护栏** | Control/Chat(20) · Standard(10) · Heavy ACP(3) 三车道隔离 + 双维美元红线熔断 + pi-telemetry Span 追踪 | 重型研发任务跑满时群聊依旧秒回；80% 预警、100% 自动熔断，毫秒级定位慢步骤与缓存未命中 |
| **5. 角色三层独立空间** | ①只读母包层 + ②跨项目专属家园（独立会话与 memory-wiki）+ ③项目内角色私有桌面 roles/<id>/scratch/ | 无论多子 Agent 并发还是单入口动态切换角色，每个角色的工作目录、草稿与知识库 100% 物理隔离 |
| **6. ACP 特种插槽** | 85% 常规节点走 OpenClaw 内置轻量循环；15% 重编码与自进化节点经原生 runtime.acp 挂 Codex / Claude / Hermes | 兼顾日常任务极低 Token 底噪与顶级跨文件工程能力、Hermes 实战自动提炼新技能的自学习能力 |
| **7. 多模型容灾网关** | 复用 CC Switch 本地多供应商协议互转 Proxy、HTTP 429 指数退避、熔断器自动 Failover 与管理员运行时热切换 | 主用模型限流或抖动时无感切备用供应商，支持管理员通过管家 Bot 一键热切线上路由 |
| **8. 开放可复现生态** | crew.yaml 内置 environmentContract 能力契约 + .crewignore 纯净白名单打包 + init/pack/doctor/install CLI | 剥离本地脏会话与私有渠道名，任何人拿到 .crew.zip 先跑 doctor 零消耗核验环境即可 100% 复现 |
| **9. 双栖只改本体围栏** | CrewForge 四步造队方法论 + 线上管家 Bot 与本地 Coding Agent 共用 OntologyFence 写入守卫 | 支持对话式引导试跑与持续个性化微调，物理锁死只准改 crews/<id>/ 本体资产，冻结内核零触碰 |
| **10. 线上报错自愈闭环** | IncidentHealer 10分钟滑窗指纹聚合 Notify → 自动抓 Span 黑匣子唤起诊断 Agent → 推补丁卡片一键热修续跑 | 杜绝告警风暴，线上逻辑缺陷当场诊断生成本体补丁并沉淀进 Promptfoo 回归题库 |
| **11. 唯一文档与画板** | 复用 feishu-docx-engine 块级乐观锁删旧插新 + @larksuite/cli 画板结构化制图 + 划词批注物理切片局部修订 | 文档 URL 终身不变、未改章节不丢评论、人工手改弹冲突合并卡、断网重跑不重复插图 |
| **12. 安全沙箱与运维** | Docker Socket Proxy 管无网计算池与带租约预览容器；DoH+Fake-IP 防 SSRF；双端口 CSP 防 XSS；25s 优雅停机 | 根治容器调 Docker 死结、0777 权限与僵尸容器；兼容国内透明代理；长期运行数据库不膨胀 |


### 1.1 成熟开源 SDK 与核心组件直接复用清单


| 分层归属 | 直接复用的开源项目 / SDK 包 | 许可证 | 在 CrewOS 中直接调用的核心接口与职责 |
| --- | --- | --- | --- |
| **飞书双通道层** | @larksuite/openclaw-lark & @larksuiteoapi/node-sdk | MIT | 支撑业务主 Bot 与管理员管家 Bot 长连接接入、CardKit V2 流式卡片、表单回调与附件流式下载 |
| **飞书文档与画板** | feishu-docx-engine (feishu-md-sync) & @larksuite/cli | MIT | 带远端 revision_id 乐观锁的块级删旧插新、pull/diff/merge 合并及 Mermaid/Vega 转飞书高清画板 |
| **多模态提取层** | microsoft/markitdown + PyMuPDF + SheetJS | MIT | 零大模型开销将 Excel/Word/PPT/PDF/音频统一转换为带页码与表头结构的纯净 Markdown |
| **持久化编排层** | @earendil-works/pi-durable & @earendil-works/pi-telemetry | MIT | SQLite WAL 事务步骤书签 defineTask、关口挂起唤醒 defineSignal、幂等 requestId 与 OpenTelemetry Span 计量 |
| **多角色宿主底座** | openclaw/openclaw (@openclaw/gateway-client & memory-wiki) | MIT | Gateway Protocol v4 RPC、agents.entries 多角色隔离、Access Profiles 权限档位及角色级编译型 Wiki |
| **ACP 重装研发器** | @openai/codex-sdk & @anthropic-ai/claude-agent-sdk | Apache-2.0 / 商业SDK | 经 OpenClaw runtime.type='acp' 按需挂载：提供内核级沙箱、跨文件工程构建与线上故障黑匣子诊断 |
| **ACP 自进化特种兵** | NousResearch/hermes-agent (hermes -p <profile> acp) | MIT | 经标准 ACP 协议挂载特种调研与造队拆解 Profile：复用角色克隆与复杂任务后自动提炼新 SKILL.md 能力 |
| **模型网关与同步** | CC Switch 核心模块 (farion1231/cc-switch) | MIT | 多模型协议转换、HTTP 429 熔断器故障转移 Failover、端点测速及跨 CLI 供应商/MCP 配置同步 |
| **容器安全代理** | tecnativa/docker-socket-proxy | Apache-2.0 | 只读白名单暴露受限 Docker API，阻断特权宿主机挂载，通过内存 Tar 流实现零 0777 文件进出 |
| **自动评测与红队** | promptfoo/promptfoo | MIT | 声明式 promptfooconfig.yaml 回归评测、JS 确定性断言 + llm-rubric 混合打分与安全红队扫描 |


---

## 2. 五层施工全景图、角色三层独立空间与内核冻结边界


![图 2-1：CrewOS 五层全开源组装与双入口自进化施工全景图](./assets/06-technical-construction-blueprint.png)

*图 2-1：CrewOS 五层全开源组装与双入口自进化施工全景图*


> **代码清单 · Mermaid · 五层双入口与三层独立空间施工拓扑图（供 Markdown 直接渲染与检索）**

```mermaid
flowchart TB
  subgraph L1["L1 双入口接入与展现层"]
    WB["业务主 Bot (@larksuite/openclaw-lark)<br/>常驻群话题 Thread + 0ms 斜杠"]
    AB["管理员与造队管家 Bot<br/>引导式造队 / 实时热调 / Notify 自愈"]
    DOC["唯一飞书云文档 & 画板<br/>feishu-docx-engine + @larksuite/cli"]
    WEB["Web 全景指挥台 (:4870 seq SSE)<br/>隔离预览网关 (:4871 CSP)"]
  end
  subgraph L2["L2 持久化编排与线上自愈层"]
    TRI["三车道并发隔离池<br/>Control(20) / Standard(10) / Heavy(3)"]
    DUR["pi-durable 话题状态机<br/>defineTask 书签 + PureValidator/幂等Hook"]
    BDG["双维账单红线熔断 & pi-telemetry Span"]
    HEAL["IncidentHealer 10m 滑窗聚合告警<br/>黑匣子诊断 + 一键热修补丁"]
  end
  subgraph L3["L3 多角色独立宿主与模型网关层"]
    OC["OpenClaw Gateway (@openclaw/gateway-client v4)"]
    ISO["角色三层物理隔离空间守卫<br/>母包只读 + 角色家园 + 私有 roles/id/scratch/"]
    ACP["ACP 特种插槽<br/>Codex SDK / Claude SDK / Hermes Profile"]
    CCS["CC Switch 多模型故障转移网关<br/>协议互转 + 429 熔断切换"]
  end
  subgraph L4["L4 角色专属知识库与安全沙箱层"]
    WIKI["OpenClaw memory-wiki (vault.scope='agent')"]
    SURG["公共黑板 project-board + 章节物理切片修订"]
    SBX["tecnativa/docker-socket-proxy<br/>65534 无网 Tar流计算池 + 租约预览容器"]
    SSRF["Fake-IP 兼容 DoH 防 SSRF 安全工具集"]
  end
  subgraph L5["L5 存储运维、内核围栏与开放复现生态层"]
    SQL["Node 24 原生 SQLite WAL (12 张核心表)"]
    FENCE["OntologyFence 硬围栏<br/>双栖微调只准改 crews/* · 严禁碰冻结内核"]
    CLI["可复现生态 CLI (init/pack/doctor/install)<br/>environmentContract + Promptfoo 门禁"]
  end
  WB & AB --> TRI --> DUR
  DUR --> OC & BDG & DOC & HEAL
  OC --> ISO & ACP & CCS & WIKI
  ACP --> SBX & SSRF
  AB & CLI --> FENCE --> SQL
```


### 2.1 角色三层物理独立存储与工作空间契约（支持多 Agent 与单入口切分身）

无论是并发拉起多个独立子 Agent，还是未来由单一主控入口按步骤动态切换不同角色身份，系统在物理目录层严格为每一个角色切分三层独立空间，彻底杜绝角色间草稿文件、会话记忆与编译知识的相互污染：


> **代码清单 · Directory Layout · 平台冻结内核 vs 角色三层物理隔离空间标准布局**

```text
crew-os/
├── packages/                              # 【绝对冻结内核：禁止任何造队或线上热调操作写入】
│   ├── protocol/                          # 全局契约 Schema (含 environmentContract 跨环境复现协议)
│   ├── core-guard/                        # ontology-fence.ts (只准改本体围栏)、路径守卫、反空壳质检器
│   ├── mcp-safe-tools/                    # Fake-IP DoH 防 SSRF 抓取器、计算器、沙箱工具
│   └── cli/                               # `npx crewpack init | pack | doctor | eval | install` 开放生态 CLI
├── apps/server/ & apps/web/               # 【绝对冻结内核：双入口守护服务与全景指挥台】
│
├── crews/<packId>/                        # 【第 1 层：角色静态本体母包层（运行期 :ro 只读挂载，微调时进草稿分支）】
│   ├── crew.yaml                          # 含 environmentContract（模型能力特征、所需工具、沙箱镜像约定）
│   ├── workflow.yaml                      # 跨角色 DAG 与校验门禁
│   ├── evals/promptfooconfig.yaml         # 内置黄金回归考题集
│   └── roles/<roleId>/                    # 角色四件套静态定义：IDENTITY.md / SOUL.md / AGENTS.md / skills/* / wiki/
│
├── data/agent-homes/<packId>/<roleId>/    # 【第 2 层：跨项目角色长期专属家园（角色间物理隔离）】
│   ├── agent/openclaw-agent.sqlite        # 该角色专属持久化会话与模型路由状态
│   └── wiki-vault/                        # OpenClaw memory-wiki (scope="agent") 该角色专属编译快照与 human 置顶块
│
└── workspace/<projectId>/                 # 【第 3 层：单项目隔离工作区】
    ├── inputs/ & context/                 # 入站多模态解析档案 (.digest.md) 与只读公共事实黑板 project-board.json
    ├── roles/
    │   ├── coordinator/scratch/           # 协调官私有草稿桌面（切换至该角色时 cwd 强制锁死于此，他角禁读禁写）
    │   ├── spec-architect/scratch/        # 架构师私有推导桌面
    │   ├── fullstack-builder/scratch/     # 研发私有临时验算桌面
    │   ├── qa-security-auditor/scratch/   # 审计官私有对抗脚本草稿桌面
    │   └── docs-growth-specialist/scratch/# 文档官私有提纲草稿桌面
    └── artifacts/                         # 唯一跨角色契约交接区：仅定稿产物按 crew.yaml 声明路径发布至此供下游只读
```


### 2.2 五层 20 模块工程施工拆解总表


| 分层 | 模块源码路径 | 核心工程职责 | 关键暴露接口 | 批次 |
| --- | --- | --- | --- | --- |
| **L5 存储** | store/sqlite-maint.ts | 初始化 node:sqlite (WAL) 12 张表、复合唯一索引及每日归档防膨胀清理 | openWalDb(), tx(), runDailyVacuumCheck() | P1 |
| **L5 运维** | ops/graceful-lifecycle.ts | 注册 SIGTERM/SIGINT 停收新事件、25s 等待在途原子步排空、回收容器并刷盘 | registerGracefulShutdown(server, runner) | P1 |
| **L5 围栏** | core-guard/ontology-fence.ts | 执行只改本体·禁碰内核物理守卫，拦截线上管家 Bot 或本地 Agent 越界改内核 | assertOntologyOnlyMutation(), applyOntologyPatch() | P1 |
| **L3 宿主** | runtime/openclaw-bridge.ts | 封装 @openclaw/gateway-client v4 握手、角色分身切换、幂等发送与毫秒级中断 | runRoleNode(), abortProjectTurns() | P1 |
| **L3 宿主** | runtime/access-guard.ts | 挂载角色三层独立空间，自动将 cwd 锁定至 roles/<rid>/scratch/ 并校验交接区权限 | prepareRoleIsolatedWorkspace(), assertSafePath() | P1 |
| **L3 模型** | runtime/model-proxy.ts | 集成 CC Switch 多供应商协议互转、429 熔断 Failover 与管家 Bot 运行时热切 | routeCompletionWithFailover(), hotUpdateRoute() | P1 |
| **L2 编排** | engine/lane-triage.ts | 维护 Control/Chat(20)、Standard(10)、Heavy(3) 信号量池与入站意图路由 | runInLane(), classifyInboundIntent() | P1 |
| **L2 编排** | engine/durable-workflow.ts | 基于 pi-durable defineTask/defineSignal 驱动话题项目书签与 PureValidator/Hook 分离 | startOrResumeProject(), runIdempotentHook() | P1 |
| **L2 编排** | engine/budget-telemetry.ts | 集成 pi-telemetry 记录毫秒级 Span、缓存命中率，执行单步与总账单双红线熔断 | recordAndEnforce(), getSpanWaterfall() | P1 |
| **L1 接入** | gateway/feishu-channel.ts | 支撑业务主 Bot 与管理员管家 Bot 双通道、双域名适配、0ms 斜杠拦截与流式卡片 | bootDualFeishuBots(), tryHandleSlashFastPath() | P1 |
| **L1 接入** | gateway/intake-parser.ts | SHA256 判重缓存 + markitdown/PyMuPDF 零费解析 + 轻量视觉 OCR 建档 | ingestInboundMedia() | P2 |
| **L3 宿主** | runtime/acp-adapters.ts | 配置 OpenClaw runtime.acp 按角色挂载 Codex SDK、Claude SDK 与 Hermes Profile | buildAcpRuntimeDescriptor() | P2 |
| **L4 沙箱** | sandbox/docker-manager.ts | 经 docker-socket-proxy 管理 65534 无网 Tar流计算池与带租约 TTL 预览容器 | execInCalcPool(), launchLeasedPreview() | P2 |
| **L4 安全** | mcp-safe-tools/safe-fetch.ts | 识别 198.18.0.0/15 Fake-IP 并经可信 DoH 二次校验真实公网 IP，阻断内网 SSRF | safePublicFetch(url) | P2 |
| **L1 接入** | gateway/feishu-doc-sync.ts | 集成 feishu-docx-engine 乐观锁删旧插新、冲突选择卡与 @larksuite/cli 画板制图 | syncDocxWithOptimisticLock() | P2 |
| **L4 记忆** | memory/board-and-surgery.ts | 管理项目公共黑板决议链、只读来源账本及划词批注物理切片局部替换 | surgicalPatchSectionByComment() | P2 |
| **L2 自愈** | ops/incident-healer.ts | 10分钟滑窗指纹去重 Notify 告警、抓取黑匣子调诊断 Agent 拟定热修补丁并续跑 | reportIncidentAndAutoDiagnose(), applyHotfix() | P2 |
| **L4 记忆** | memory/agent-wiki.ts | 管理角色独立 memory-wiki 编译、检索、矛盾体检及管家 Bot 置顶规则热写入 | hotInjectHumanRule(), lintAgentWiki() | P3 |
| **L1 展现** | web/server.ts | 提供飞书 SSO、带 seq 游标的低耗增量 SSE (:4870) 与独立源 CSP 预览代理 (:4871) | streamIncrementalEvents(), servePreviewCsp() | P3 |
| **L5 生态** | cli/ & studio/crew-forge.ts | 实现 init/pack/doctor/install 可复现生态命令、GitHub 拆解造队与 Promptfoo 门禁 | packCleanBundle(), doctorCheckEnv(), runEvalGate() | P3 |


---

## 3. 存储底座深度拆解：SQLite (WAL) 12 表模型与防膨胀设计


> **💡 核心数据建模红线：复合唯一键保障「一常驻群 × 无限并发话题项目」**
> projects 表严禁对 feishu_chat_id 单独建立 UNIQUE 约束，统一在 (feishu_chat_id, feishu_root_id) 上建立复合唯一索引，使同一个常驻业务群可同时并行推进任意多个互不干扰的飞书话题项目。


> **代码清单 · SQL · apps/server/src/store/schema.sql (生产级完整 12 张表 DDL)**

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA auto_vacuum = INCREMENTAL;

-- 1. 常驻业务群配置表（支持国内 feishu 与海外 lark 双域名及管家 Bot 热调预算）
CREATE TABLE IF NOT EXISTS channels (
  chat_id             TEXT PRIMARY KEY,
  feishu_domain       TEXT NOT NULL DEFAULT 'feishu',
  name                TEXT NOT NULL,
  default_pack_id     TEXT NOT NULL,
  default_budget_usd  REAL NOT NULL DEFAULT 2.00,
  step_budget_usd     REAL NOT NULL DEFAULT 0.40,
  channel_context     TEXT NOT NULL DEFAULT '',
  created_at          TEXT NOT NULL
);

-- 2. 不可变战队包仓库（记录环境复现契约、反空壳质检与 Promptfoo 评测门禁状态）
CREATE TABLE IF NOT EXISTS crew_packs (
  pack_id             TEXT NOT NULL,
  version             TEXT NOT NULL,
  pack_hash           TEXT NOT NULL,
  storage_dir         TEXT NOT NULL,
  manifest_json       TEXT NOT NULL,
  env_contract_json   TEXT NOT NULL DEFAULT '{}',     -- 跨环境复现所需能力特征与工具契约
  anti_hollow_passed  INTEGER NOT NULL DEFAULT 0,
  eval_passed         INTEGER NOT NULL DEFAULT 0,
  eval_report_json    TEXT,
  status              TEXT NOT NULL DEFAULT 'draft',  -- draft | canary | active | archived
  published_at        TEXT,
  PRIMARY KEY (pack_id, version, pack_hash)
);

-- 3. 项目主表（以复合唯一键绑定常驻群内的独立飞书话题 Thread）
CREATE TABLE IF NOT EXISTS projects (
  id                  TEXT PRIMARY KEY,
  title               TEXT NOT NULL,
  demand_raw          TEXT NOT NULL,
  feishu_domain       TEXT NOT NULL DEFAULT 'feishu',
  feishu_chat_id      TEXT NOT NULL,
  feishu_root_id      TEXT NOT NULL,
  feishu_thread_id    TEXT,
  is_dedicated_chat   INTEGER NOT NULL DEFAULT 0,
  summary_card_id     TEXT,
  owner_union_id      TEXT NOT NULL,
  pack_id             TEXT NOT NULL,
  pack_version        TEXT NOT NULL,
  pack_hash           TEXT NOT NULL,
  current_node_id     TEXT NOT NULL,
  status              TEXT NOT NULL,
  active_card_token   TEXT,
  budget_limit_usd    REAL NOT NULL DEFAULT 2.00,
  step_limit_usd      REAL NOT NULL DEFAULT 0.40,
  spent_usd           REAL NOT NULL DEFAULT 0.00,
  budget_warned_80    INTEGER NOT NULL DEFAULT 0,
  error_message       TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE (feishu_chat_id, feishu_root_id)
);

-- 4. 持久化步骤书签与 Span 计量表
CREATE TABLE IF NOT EXISTS step_checkpoints (
  project_id          TEXT NOT NULL REFERENCES projects(id),
  node_id             TEXT NOT NULL,
  status              TEXT NOT NULL,
  input_lineage_sha   TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  runtime_kind        TEXT NOT NULL,
  model_used          TEXT,
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  cost_usd            REAL NOT NULL DEFAULT 0.00,
  duration_ms         INTEGER NOT NULL DEFAULT 0,
  failover_count      INTEGER NOT NULL DEFAULT 0,
  updated_at          TEXT NOT NULL,
  PRIMARY KEY (project_id, node_id)
);

-- 5. 外部副作用幂等登记表
CREATE TABLE IF NOT EXISTS idempotent_hooks (
  idempotency_key     TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  hook_name           TEXT NOT NULL,
  result_json         TEXT NOT NULL,
  executed_at         TEXT NOT NULL
);

-- 6. 单调递增增量事件表（驱动 Web 控制台 seq 游标 SSE）
CREATE TABLE IF NOT EXISTS project_events (
  seq                 INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id          TEXT,
  dedup_key           TEXT UNIQUE,
  kind                TEXT NOT NULL,
  actor_union_id      TEXT,
  actor_name          TEXT NOT NULL,
  payload_json        TEXT NOT NULL,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_project_seq ON project_events(project_id, seq);

-- 7. 产物修订快照与上游血缘表
CREATE TABLE IF NOT EXISTS artifact_revisions (
  project_id          TEXT NOT NULL REFERENCES projects(id),
  artifact_id         TEXT NOT NULL,
  version             INTEGER NOT NULL,
  rel_path            TEXT NOT NULL,
  content_sha256      TEXT NOT NULL,
  snapshot_path       TEXT NOT NULL,
  upstream_hashes     TEXT NOT NULL,
  created_by_agent    TEXT NOT NULL,
  trigger_reason      TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  PRIMARY KEY (project_id, artifact_id, version)
);

-- 8. 唯一飞书云文档乐观锁与画板图表幂等映射表
CREATE TABLE IF NOT EXISTS feishu_doc_bindings (
  project_id          TEXT NOT NULL,
  artifact_id         TEXT NOT NULL,
  feishu_doc_id       TEXT NOT NULL UNIQUE,
  last_synced_ver     INTEGER NOT NULL DEFAULT 0,
  last_doc_rev_id     INTEGER NOT NULL DEFAULT 0,
  section_map_json    TEXT NOT NULL DEFAULT '[]',
  diagram_hashes_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (project_id, artifact_id)
);

-- 9. 多模态 SHA256 解析缓存与外部事实溯源账本
CREATE TABLE IF NOT EXISTS media_parse_cache (
  file_sha256         TEXT PRIMARY KEY,
  mime_type           TEXT NOT NULL,
  parsed_markdown     TEXT NOT NULL,
  last_hit_at         TEXT NOT NULL,
  created_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_ledger (
  source_id           TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  kind                TEXT NOT NULL,
  locator             TEXT NOT NULL,
  content_sha256      TEXT NOT NULL,
  snapshot_path       TEXT NOT NULL,
  fetched_at          TEXT NOT NULL
);

-- 10. 飞书关口打回与线上故障沉淀考题候选池
CREATE TABLE IF NOT EXISTS eval_candidates (
  id                  TEXT PRIMARY KEY,
  pack_id             TEXT NOT NULL,
  project_id          TEXT NOT NULL,
  failed_node_id      TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  demand_snapshot     TEXT NOT NULL,
  bad_output_excerpt  TEXT NOT NULL,
  human_reject_reason TEXT NOT NULL,
  exported_to_yaml    INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL
);

-- 11. 线上异常自动 Notify 指纹聚合与诊断自愈台账表
CREATE TABLE IF NOT EXISTS incident_alerts (
  fingerprint         TEXT PRIMARY KEY,               -- sha256(severity + module + packId + nodeId + errCode)
  severity            TEXT NOT NULL,                  -- P0 | P1 | P2
  pack_id             TEXT,
  sample_project_id   TEXT,
  failed_node_id      TEXT,
  occurrence_count    INTEGER NOT NULL DEFAULT 1,
  window_start_at     TEXT NOT NULL,                  -- 10 分钟防刷屏滑动窗口起点
  notify_card_id      TEXT,                           -- 运维群/管家 Bot 原位更新的告警卡 ID
  bundle_path         TEXT NOT NULL,                  -- 自动抓取的黑匣子诊断快照路径
  proposed_patch_json TEXT,                           -- 诊断 Agent 拟定的角色本体热修补丁 Diff
  heal_status         TEXT NOT NULL DEFAULT 'open',   -- open | auto_healed | patch_ready | hotfix_applied
  updated_at          TEXT NOT NULL
);

-- 12. 角色本体双栖交互微调审计与回滚快照表（记录线上管家 Bot 与本地 Agent 每次改包）
CREATE TABLE IF NOT EXISTS ontology_tuning_commits (
  commit_id           TEXT PRIMARY KEY,
  pack_id             TEXT NOT NULL,
  source_channel      TEXT NOT NULL,                  -- 'admin_bot_online' | 'local_coding_agent' | 'incident_hotfix'
  operator_id         TEXT NOT NULL,
  touched_files_json  TEXT NOT NULL,                  -- 严格校验均位于 crews/<packId>/ 内，0 内核文件
  prev_pack_hash      TEXT NOT NULL,
  next_pack_hash      TEXT NOT NULL,
  smoke_eval_passed   INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL
);
```


### 3.1 数据库长期运行防膨胀与 WAL 自洁策略

- **滚动冷热归档与淘汰：**每日凌晨定时压缩归档已完成满 30 天项目的 `project_events` 明细，淘汰 45 天未命中的 `media_parse_cache` 缓存，清理已关闭满 30 天的历史告警诊断包。
- **WAL 截断与增量回收：**每小时空闲窗口及优雅停机末尾执行 `PRAGMA wal_checkpoint(TRUNCATE)`、`PRAGMA incremental_vacuum(2000)` 与 `PRAGMA optimize`。

---

## 4. 核心工程子系统深度拆解


### 4.1 开放式可复现团队包协议（environmentContract + pack/doctor/install）

- **能力特征声明解耦私有环境：**为确保一位创作者在本地打磨好的团队包发给任何外部团队都能零障碍复现，`crew.yaml` 通过 `environmentContract` 声明抽象能力要求（如 `modelTiers: { default: [tool_use], architect: [tool_use, vision], critic: [reasoning] }`、`requiredMcpTools: [safe_fetch, sandbox_calc]`、`sandboxImage: crewos/sandbox-py-node:1.0`），绝不写死作者私有的 API BaseURL、个人飞书群 ID 或本地绝对路径。
- **纯净白名单打包（`.crewignore` 强剥离）：**执行 `npx crewpack pack` 时，打包器严格按白名单仅收录 `crew.yaml`、`workflow.yaml`、`evals/` 及各角色 `IDENTITY.md / SOUL.md / AGENTS.md / skills/*/SKILL.md / wiki/{WIKI.md,index.md,concepts,syntheses}`，自动剥离一切运行期产生的 `.sqlite` 会话库、`scratch/` 草稿与敏感密钥，生成带 `crewpack.lock.json` 校验清单的 `.crew.zip`。
- **零消耗复现预检（`npx crewpack doctor`）：**外部使用者导入前运行 `npx crewpack doctor <pack.zip>`，CLI 自动核对目标机器的 `CC Switch` 模型池是否具备对应视觉/推理档位、Docker Socket Proxy 是否在线、所需内置工具是否就绪；若缺少某项映射，当场给出交互式绑定向导，通过后执行 `npx crewpack install` 自动编译各角色 `memory-wiki` 快照，实现跨机器 100% 确定性复现。

### 4.2 角色三层物理隔离空间与单入口切分身防污染机制

- **私有 `scratch/` 桌面物理隔离：**在同一项目内，每个角色拥有专属可读写目录 `workspace/<pid>/roles/<roleId>/scratch/`。哪怕编排层采用单主控会话按阶段切换不同角色分身，每次切换时路径守卫自动将该轮次的默认 `cwd` 与临时文件写权限重绑定到当前角色的 `scratch/` 目录，其他角色的 `scratch/` 目录对其不可读也不可写，彻底防止上游角色的推演废稿污染下游角色。
- **契约交接区显式发布：**角色唯有在完成自身步骤推导后，才将符合 `crew.yaml` 契约的正式成品写入 `workspace/<pid>/artifacts/<declaredPath>`，供下游声明了 `dependsOnArtifacts` 的节点只读读取。

### 4.3 管理员与造队管家 Bot + 双栖零内核侵入微调围栏

- **独立管控与造队通道：**系统支持配置独立的「运维与造队管家 Bot」（或按管理员 `union_id` 路由至内置 `ops-custodian` 管家本体），承载三大在线演进职能：① 按 CrewForge 四步法引导使用者从 GitHub 标杆项目拆解生成新团队并陪跑调优；② 在飞书对话中实时调整群预算红线、切换 `CC Switch` 主备模型、向指定角色 `memory-wiki` 热写入置顶规则；③ 接收并处置线上故障告警。
- **只改本体·严禁触碰内核硬围栏（`OntologyFence`）：**无论是线上管家 Bot 还是本地 Claude Code / Codex 交互式调整团队，所有写入操作统一经过 `OntologyFence` 物理校验：仅放行目标真实路径位于 `crews/<packId>/` 下的声明式 YAML 与 Markdown 文件；任何试图修改 `packages/*`、`apps/*`、Docker 配置或系统表的操作一律在毫秒级内硬阻断拒绝，确保千人千面调团队而平台内核稳如磐石。

### 4.4 线上报错自动 Notify 分级聚合与诊断自愈闭环（IncidentHealer）

- **分级捕获与 10 分钟滑窗去重防刷屏：**全链路异常统一汇入 `IncidentHealer`，划分为 `P0 基础设施失联`、`P1 节点阻断/预算熔断/文档同步异常`、`P2 缓存命中率或打回率劣化`。系统按 `sha256(severity + module + packId + nodeId + errorCode)` 计算故障指纹：10 分钟窗口内重复发生的同类报错不发新消息，仅原位刷新运维群/管家 Bot 的 `A-04` 卡片计数。
- **黑匣子抓取与自动拟定热修补丁：**对于瞬态限流或容器卡死，系统自动经 `CC Switch` 切备用模型或重建容器完成静默自愈；对于角色提示词或 `SKILL.md` 规则缺失引发的连续校验失败，系统自动打包失败前后的 `Span Trace`、输入载荷与校验器报错为只读黑匣子，后台唤醒只读诊断 Agent（挂载 ACP 编码诊断器）在草稿分支生成角色本体修复 Diff 并用故障输入实测验证，向管家 Bot 推送带 **`[批准热修补丁 + 自动续跑受阻项目 + 沉淀为回归考题]`** 按钮的卡片，实现分钟级线上闭环修复。

### 4.5 双域名 0ms 斜杠、多模态缓存、唯一云文档画板、SocketProxy 沙箱与安全防线

- **0ms 斜杠与多模态低成本感知：**兼容国内 Feishu 与海外 Lark 双域名，`/status /budget /stop` 网关同步直返；`markitdown` + SHA256 缓存零浪费解析复杂附件，原图仅对 `visionAccess: true` 角色开放。
- **唯一飞书云文档与结构化画板：**`feishu-docx-engine` 校验远端 `revision_id` 乐观锁执行删旧插新，遇人工手改弹 C-13 合并卡；Mermaid/Vega 代码经 `@larksuite/cli` 按哈希幂等转飞书高清画板；划词批注按二级标题物理切片修订。
- **Socket Proxy 安全沙箱与全链路安全：**经只读白名单 `docker-socket-proxy` 管理 `65534:65534` 无网 Tar 流计算池（零 `0777` 目录权限）与带 TTL 租约标签的预览容器；公网抓取采用 `198.18.0.0/15` Fake-IP 识别 + 可信 DoH 二次内网段拦截；Web 端采用单调 `seq` 增量 SSE（静置 CPU < 1%）与独立端口 `:4871` 严格 CSP 防 XSS 预览。
