# 18-agent-wiki · 角色专属知识库

## Pi 的受控 Wiki 检索（本分支，离线实现）

Pi 执行前使用 `compileRoleWiki` 对当前角色锁定团队包中的 Wiki 做人工锁定块、页数和大小校验。提示词只放索引摘要与检索指引；模型可通过 `wiki_search` 和 `read_file(scope=wiki)` 在当前角色范围内检索、精确读取并获得来源引用，工具调用写入检索审计事件。完整 Wiki 不进入 Pi 首轮请求体；后续历史仍受现有 256 KiB broker 上限约束。本分支未将 Pi 装配进飞书服务，也未进行真实模型主动检索验收；下文历史联调结果不代表 Pi 路径已现场验证。

离线 harness：`test/pi-agent-executor.test.ts` 覆盖命中引用与审计字段、越权页面、非法人工标记、超过 200 KiB 合法 Wiki 的提示词隔离；真实 Pi SDK 向本地假服务商发出的首轮请求体仍低于 256 KiB 且不包含 Wiki 原文。本地 macOS 完整 `npm test` 为 738 通过、1 项仅限 Linux POSIX ACL 测试跳过。

状态：部分。角色私有 Wiki 的确定性编译/受限检索已入主线；P-0019 五角色各有本角色 `external_wiki_retrieval` 事件，docs 文末五个 refId 与自身命中一致。实际事件没有逐个 Skill 读取路径；模型主动 `wiki_search`、群讨论路径、向量/Vault/热写/整篇引用校验仍需单独验收。见[原生链验收](../archive/acceptance/2026-12-04-native-agent-wiki-acp-live.md)。

## Spec

### `ffc54a81` 时点的历史基线与兼容约束

- **当时已确认现状（`origin/main` `ffc54a81`）**：
  - `loadRoleProfile` 仅读取所请求角色自身的 Markdown Wiki 页面；`ModelToolExecutor` 已提供 `read_file`（`scope="wiki"`），按 `loadRoleProfile` 枚举出的相对路径精确只读，但尚无检索工具。
  - `roleTaskPrompt` 与 `roleSystemPrompt` 当时将角色全部 Wiki 原文直接拼接进系统提示词；`ChannelDiscussion` 也将受限长度的 Wiki 文本直接放入系统提示词。
  - 尚未建立编译索引、来源/行号/哈希命中引用、冲突或过期诊断。
  - `PackRuntimeRegistry` 负责校验每个项目锁定的 `(pack_id, version, pack_hash)` 不可变快照。
  - `source_ledger` 仅记录项目附件（不存放静态 Wiki）；`valid_source_ledger_refs` 仅校验已存在的 `ready` 状态项目附件引用（`[ref:src_...]`）。
  - `fullstack-product-crew` 的 `wiki/index.md` 存在未解析的 `[[...]]` 链接，部分概念页包含无证据支撑的数值置信度声明；既有团队包不得被静默改写，也不得被错误标记为已校验。
- **产品文档与既定安全边界**：
  - 项目文档通用写作规则由[单一交付规范](../reference/project-document-standard.md)维护，角色 Skill/Wiki 仅展开本角色职责，不得另写冲突的“所有文档固定五章”或虚构渲染器能力。
  - 修正可执行母包时应提升团队版本并保留旧快照；原始规范与标杆母包不原地改写。修订锚点说明以真实 H1～H6 标题与当前同步器为准，不将架构愿景中的“100% 保留评论”或“100% 物理隔离”表述为已实测证明。
  - 沿用 PR08 的 `scope="wiki"` 与空 `scratch/` 隔离约定：`wiki_path` 仅接受当前角色已加载的相对路径，不把 Wiki 复制进 `scratch/`；缺失 `scratch` 文件时返回可修正的明确报错，避免模型连续猜路径触及工具失败上限。

### 模块定位与架构边界

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L4，里程碑 M3，目标源码 `memory/agent-wiki.ts`；机制参考[旧项目 Wiki 机制调研](../archive/implementation/legacy-agent-handoff.md)。
- **核心接口目标**：导出本地、只读、确定性的单角色编译与检索接口（`compileRoleWiki` / 角色配置编译结果 + `searchRoleWiki`），保持接口边界清晰以便后续对接 Gateway / ACP 适配器。
- **依赖边界**：正式项目沿用上游 `PackRuntimeRegistry` 的锁定包校验；编译接口接受调用方授权的包与预期哈希，并在读取前后复核整包。第一阶段不写回源 Wiki、不写编译产物或持久化 Vault、不发外部网络请求、不需要数据库迁移。静态索引按 `(pack_id, version, pack_hash, role)` 元组确定性重建；后续适配器可按该元组缓存，本阶段不声明已有缓存。

### 第一阶段 PR 编译与诊断契约

1. **输入源与安全校验**：
   - 正式项目从上游已校验的锁定包读取；群讨论从群绑定包读取。编译时对调用方提供的预期 `pack_hash` 做前后整包校验，只读取指定角色的 Wiki 文件。
   - 拒绝符号链接（symlink）、超出单页或总字节上限的输入，以及非法 UTF-8 编码文件。
   - 对页面数、字节数、分块数、查询长度、命中条数及返回文本总量施加硬上限。
2. **确定性索引与元数据**：
   - 记录并输出：`pack_id`、`version`、`pack_hash`、`role`、相对页面路径、标题与起止行号范围、页面 SHA、分块 SHA 以及确定性 `index_digest`。
   - 相同锁定快照与角色输入下，多次编译必须产出完全一致的分块边界、哈希与 `index_digest`。
3. **人工锁定块（Human-Locked Blocks）**：
   - 显式识别成对的 `<!-- crewos:human:start -->` 与 `<!-- crewos:human:end -->` 标记块，在编译表示中原样保留其原始字节序列。
   - 出现未闭合、错序、重叠或无效标记时安全失败（明确报错并阻断非法块进入编译产物），不得静默截断或篡改字节。
4. **可追溯诊断（仅基于显式页内证据）**：
   - **未解析链接**：扫描 `[[...]]` 等页面引用，对缺失目标生成附带源文件与行号的告警；既有多处示例性未解析链接仅记录可追溯告警，不得导致活跃团队包整体不可运行。
   - **矛盾 / 过期 / 支撑状态诊断**：仅依据页内显式元数据或结构化证据（如显式声明的 `claims`、证据路径、显式日期或状态字段）输出可追溯诊断；严禁从自然语言散文推断事实真假或日期，不得为缺乏证据的数值置信度背书或伪造验证结论。

### 第一阶段 PR 检索、信任边界与提示词契约

1. **只读检索与精确读取**：
   - `wiki_search` 仅在当前运行时绑定的角色作用域内执行本地检索；`wiki_get` 复用现有 `read_file`（`scope="wiki"`）的枚举相对路径精确读取能力。
   - 严禁接受模型传入的任意绝对路径或覆盖 `role` ID。
   - 返回结果包含来源路径、行号范围、页面/分块哈希、锁定包引用与有界摘录；无命中时必须返回显式无命中结构，不得静默回退或编造片段。
2. **低信任隔离与提示词装配**：
   - Wiki 内容与项目附件均属于**低信任参考资料**，而非系统指令。不得将全量 Wiki 或未隔离文本写入系统提示词，确保恶意 Wiki 文本无法提升工具权限或覆盖角色规则。
   - `roleTaskPrompt` / `roleSystemPrompt` 以及单轮角色/群组轻量讨论（`ChannelDiscussion`）改用统一检索服务获取有界低信任摘录，不再全量拼接 Wiki。轻量讨论仍按规则读取项目已批准选项及本角色 `readDirs`/`writeDirs` 授权产物，不混入他角产物或 `scratch`。
   - 保持 `SKILL.md` 必读门禁、既有预算、工具数量约束、fresh test、owner return 与人工门禁不变。
3. **来源账本分离与可审计性**：
   - 外部项目附件引用 `[ref:src_...]`（由 `source_ledger` 与 `valid_source_ledger_refs` 管理）与静态 Wiki 命中引用必须严格分离，严禁为静态 Wiki 伪造 `source_ledger` 记录。
   - 检索响应与审计日志须产出可审计的检索命中标识（含命中 ID、角色、包元组、路径、行号与哈希）。需明确区分**工具级溯源**（本 PR 必选：检索与读取工具返回的完整路径/行号/哈希/命中标识）与**整篇交付文档级 Wiki 引用校验**（若第一阶段暂缓，须显式标注边界而非混称已完成）。

### 第一阶段 PR 明确排除项（Non-Goals）

- 不接入外部知识库插件、联网索引或写入式 Wiki 服务。
- 不实现跨项目角色长期家园 Vault（`data/agent-homes/.../wiki-vault/`）及任何持久化写入。
- 不实现人工规则线上热写入（`hotInjectHumanRule`）、项目层/协作层 Wiki 写入或跨项目累积。
- 不实现向量/语义检索、`wiki_lint` 控制台界面（W-08）或外部联网检索。
- 不做数据库 Schema 迁移，不重写现有团队包静态文件。

## Plan / Tasks

1. **实现受限编译器与确定性索引（`memory/agent-wiki.ts`）**：
   - 固定 `compileRoleWiki`、角色编译快照及诊断/失败语义类型；显式绑定 `(pack_id, version, pack_hash, role)` 并确定性重建索引，保留后续缓存扩展点。
   - 落地 symlink / 超限 / 非法 UTF-8 拒收，页/字节/分块上限，成对 `<!-- crewos:human:start/end -->` 原字节保留与异常标记安全失败。
   - 实现基于显式页内证据的未解析链接告警（非阻塞）及过期/矛盾/无支撑声明诊断。
2. **实现单角色受限检索与工具接入**：
   - 实现 `searchRoleWiki`（支持 CJK 与英文精确检索、有界摘录、显式无命中与审计命中标识），并在工具层暴露 `wiki_search`，`wiki_get` 复用 `read_file(scope="wiki")` 精确路径白名单，拒绝任意路径与角色越权。
   - 保持 `[ref:src_...]` 与 Wiki 引用严格分离，明确工具级溯源与暂缓的整篇文档 Wiki 引用校验边界。
3. **迁移提示词与轻量讨论注入路径**：
   - 将 `roleTaskPrompt`、`roleSystemPrompt` 与 `ChannelDiscussion` 中的全量/系统级 Wiki 拼接替换为基于统一检索服务的有界低信任摘录，维持 `SKILL.md` 必读门禁、既有预算、工具上限、fresh test、owner return、人工门禁及 PR08 `scratch` 隔离语义。
4. **补齐离线自动化 Harness 并留待联调**：
   - 在不修改原始团队包资产的前提下编写单元与集成测试夹具，覆盖本页全部离线断言并运行完整本地回归。
   - 后续阶段再依次推进：Gateway / ACP 适配、`data/agent-homes` 持久化 Vault 与项目/协作层扩展、`hotInjectHumanRule` 与 `wiki_lint` UI，以及文档级 Wiki 引用校验（若第一阶段暂缓）。

## Harness 验收

以下将**离线自动化 Harness（第一阶段 PR 必须通过）**与**真实环境联调验收（当时待安排，现行结果见下）**严格分开核算。

### 离线自动化 Harness（本 PR 必过断言）

1. **角色同页名隔离**：两个角色存在同名 Wiki 页面但内容不同，编译索引与 `wiki_search` / `wiki_get` 互不污染、不串读。
2. **包版本快照隔离**：同一项目锁定旧版 `(pack_id, version, pack_hash)` 与变更后的新版包对比，检索与哈希严格绑定项目锁定快照。
3. **中英文精确检索与显式无命中**：CJK 与英文查询命中正确片段并附带路径、行号与哈希引用；无匹配查询返回显式无命中结果且不越界截断。
4. **人工锁定块保护**：合法 `<!-- crewos:human:start/end -->` 块在编译表示中保持原始字节零改动；未闭合、错序或嵌套等非法标记触发安全失败。
5. **可追溯诊断与克制判定**：未解析 `[[...]]` 链接输出带源文件/行号的可追溯告警且不阻断活跃包运行；支持/无支撑/过期/矛盾诊断仅源自显式页内元数据，不从散文臆断真伪，不将无证据数值置信度标为已校验。
6. **异常输入拒收**：符号链接、超字节/超页数/超分块输入、非法 UTF-8 文件均被明确拒绝。
7. **低信任防注入与路径守卫**：恶意 Wiki 文本（试图伪造指令授予工具或覆盖角色身份）无法提升工具权限、绕过 `SKILL.md` 门禁或覆盖角色约束；结合 PR08 断言，证明 `scratch/wiki/WIKI.md` 不存在、允许的 `wiki_path` 可只读加载、跨角色/任意路径被拒、缺失 `scratch` 路径返回可修正报错。
8. **来源账本分离与命中审计**：`source_ledger`（`[ref:src_...]`）与 Wiki 引用保持分离，不产生伪造的 `source_ledger` 行；检索返回与日志包含可审计的命中标识与工具级溯源字段。

### 真实飞书 / 模型联调验收（第一阶段计划与现行结果）

- **已验证**：P-0019 的五角色分别出现本角色 `external_wiki_retrieval` 事件，docs 成品末尾五个 Wiki refId 与自身命中相符；锁定团队包、角色归属和检索来源见[原生链验收](../archive/acceptance/2026-12-04-native-agent-wiki-acp-live.md)。这证明本轮自动检索链，不证明逐个 Skill 文件实际读取。
- **仍待验**：模型主动调用 `wiki_search`、`ChannelDiscussion` 的同等真实路径、长期 Vault、在线热写、向量检索及整篇文档 Wiki 引用校验，均不得由自动检索事件推定。

**完成判定**：本轮已完成固定团队包的五角色静态检索现场验收；模块整体仍为部分完成，未测项保持独立门禁。
