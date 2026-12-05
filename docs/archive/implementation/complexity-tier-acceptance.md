# F3 · 复杂任务分级验收与独立行为验收

本页定义 F3 的可复用交付：`case_set=f3-complexity-v1`、`acceptance=deterministic-v1`。它补上 F1 只读事件账本的盲区：F1 能证明五角色交接、同源测试、返工与负责人关口，但不能证明交付的应用在运行时真的满足需求。F3 用三级合成任务把「题面难度」与「可执行验收」绑定，并对交付应用做独立行为验收。

## 分级口径

难度不按题面字数或节点数划分，而按交付应用必须同时满足的可执行约束划分。三级共用 `mvp-fullstack-crew` 包和同一套 F1 账本评测，避免用不同团队包抬高通过率。

| 场景 | 合成任务 | 必须覆盖的复杂度 | 独立验收重点 |
| --- | --- | --- | --- |
| `simple` | 状态页 + 只读 JSON 健康接口 | 单页 UI、只读 API、显式 404 | 页面标记、`ok=true`、服务名、未知路径 404 |
| `medium` | 留言板 | UI + JSON 写读 API、磁盘持久化、错误路径、幂等、负责人授权 | 页面表单、201/400/403、幂等重放、重启后数据仍在、删除需 token |
| `complex` | 受约束任务队列 | 依赖顺序、高优先级容量、幂等、负责人完成/删除、重启持久化互相约束 | 依赖未完成时 409、容量上限 409、完成后释放容量、重复完成 409、重启后状态与集合仍在、删除鉴权 |

三级任务的「应有行为」由 F3 夹具编写为声明式 `AcceptanceSpec`，不是由交付应用自己声明。这一点是独立验收的核心：被测应用不能通过自带的 8 个以上 `node:test` 决定自己是否合格。

## 实现位置

- `apps/server/src/eval/delivery-acceptance.ts`：通用独立行为验收器。必须先显式传入 `trust: 'trusted-local-fixtures'`；复制受信任产物到临时目录，按交付约定启动 `app/server.mjs`（`HOST`/`PORT`/`CREWOS_DATA_DIR`），按 spec 发 HTTP 请求，支持阶段间重启、状态码/JSON 路径/类型/长度/文本/响应头断言；返回逐项 `passed|failed`、`failedRequired`、`infrastructureError` 和重启次数。catch 分支先按已收集的 required 检查决定总 verdict：已有 required 失败时保持 `failed`，只有没有任何 required 失败时才记 `unevaluable`。
- `apps/server/src/eval/complexity-tiers.ts`：三级任务定义、验收 spec、`evaluateTier`、`summarizeTiers` 与 `eval:tiers` CLI。`TierResult` 分开记录 `deliveryVerdict`（交付应用独立行为验收）与 `endToEndVerdict`（真实模型 + 飞书完整链路）；离线模式后者固定 `unevaluable`、`endToEndReason: LIVE_EVIDENCE_MISSING`。汇总同样分为 `summary.delivery` 与 `summary.endToEnd`，不把两者合并成单一 `passed`。结果固定标注 `executionMode: trusted-local-fixtures`、`proves`、`liveEvidence: unevaluable` 和未测边界。
- `apps/server/src/eval/container-acceptance.ts`：容器内 HTTP 探针。`eval:probe` 在已批准的预览内部网络中启动固定镜像的受限探针容器，按 `AcceptanceSpec` 发请求并把原始响应交回宿主评估；拒绝未固定镜像、非预览网络、公网/凭据/带路径目标和缺少 `--approved-preview` 的调用。
- `test/complexity-tiers.test.ts`：真实 `WorkflowRunner` + 真实 `CrewDb` + 本机 Node 进程（非隔离）+ 确定性夹具执行器，跑完三级任务并执行独立验收；另含「坏应用」对照、失败后重启异常仍保持 `failed` 的回归，以及缺少信任声明时拒绝执行的回归。
- `test/container-acceptance.test.ts`：验证探针脚本、容器安全参数、拒绝不安全目标、重启不可用时仅跳过持久化断言并继续非依赖项、已知失败保留，以及 CLI 默认 Docker 绝对路径与相对命令拒绝。
- `package.json`：新增 `npm run eval:tiers` 与 `npm run eval:probe`。

```bash
npm run eval:tiers -- --artifacts /path/to/trusted-fixture/artifacts --tier medium --trusted-local-fixtures
npm run eval:tiers -- --artifacts /path/to/trusted-fixture/artifacts --tier all --trusted-local-fixtures
```

CLI 只接受显式 `--trusted-local-fixtures`；缺省拒绝运行并提示真实 Agent 产物应走隔离容器路径。它不访问模型、飞书、Docker 或常驻服务。退出码只反映交付应用验收（`delivery`）：`failed` 或 `unevaluable` 返回 2；`endToEnd` 在离线模式恒为 `unevaluable`，由输出单独标明，不折叠进 `delivery`。

## 信任边界与执行方式

- `eval:tiers` 及 `runDeliveryAcceptance` 会在本机以当前用户身份执行传入的 `app/server.mjs`。这是**受信任本地夹具的执行器，不是沙箱，也不是隔离边界**。
- 因此执行前必须显式声明 `trust: 'trusted-local-fixtures'`，CLI 必须传 `--trusted-local-fixtures`。缺少声明时直接拒绝，不读取或启动产物。
- 不要把真实模型/Agent 生成且未经审查的产物指向该 CLI。真实产物应在既有的 Docker 无网、只读、非 root 沙箱或预览容器中运行，再用 `eval:probe` 在隔离网络内验收。探针容器固定镜像、只读根文件系统、非 root、`cap-drop ALL`、无宿主挂载，只发题面声明的 HTTP 请求；它只连接 `crewos-preview-net-<lease>` 内部网络，并强制 `--approved-preview`。
- `eval:probe` 当前按阶段执行；`restart` 阶段需要宿主受控重启。缺少受控重启时，只跳过 restart 持久化断言并记 `unevaluable`，继续执行同阶段及后续不依赖重启的 required 项；总体仍为 `unevaluable`，逐项保留跳过原因。预览的 tmpfs 数据目录不满足跨重启持久化，不能把未重启的读回写成 `passed` 或 `failed`。
- 本页所有 `passed` 都只表示「受信任夹具在该本机执行器下通过独立行为验收」，不表示模型能力、飞书链路或 Docker 隔离已验收。

## 本次离线结果

运行环境：macOS、Node `v24.17.0`、本机 Node 进程（`spawn(node --test tests/server.test.mjs)`）与受信任本地夹具，确定性夹具执行器代替真实模型。命令：`npm run build && node --test dist/test/complexity-tiers.test.js`。

| 用例 | 交付应用验收 `deliveryVerdict` | 完整链路 `endToEndVerdict` | 观察 |
| --- | --- | --- | --- |
| simple | passed | unevaluable | 工作流 `done`；4/4 验收项通过 |
| medium | passed | unevaluable | 工作流 `done`；F1 8/8 `passed`；12/12 验收项通过（含一次审计 `BLOCK` 返工与一次负责人终审打回） |
| complex | passed | unevaluable | 工作流 `done`；F1 8/8 `passed`；22/22 验收项通过；依赖、容量、幂等、鉴权、重启持久化均命中 |
| 瓶颈对照 | failed | unevaluable | 坏应用经同一真实链路 `done` 且 F1 8/8 `passed`，但独立验收 `failed`；修正版 `deliveryVerdict=passed` |
| 失败后重启异常 | failed | unevaluable | required 已失败后，第二阶段重启因入口被删而失败，交付验收仍为 `failed` 且保留已知失败项 |
| 缺少信任声明 | 拒绝执行 | 不适用 | 未传 `trust: trusted-local-fixtures` 时抛 `ACCEPTANCE_TRUST_REQUIRED`，不启动产物 |

全部 6 个测试通过，`npm test` 需在合并前再跑全量。

**结果语义**：`summary.delivery` 只统计「受信任夹具在本机执行器下的独立行为验收」；`summary.endToEnd` 统计真实模型 + 飞书完整链路，离线模式全部为 `unevaluable`（`LIVE_EVIDENCE_MISSING`）。因此当前是 `delivery 3 passed / 0 failed`、`endToEnd 0 passed / 3 unevaluable`，不能读成模型 + 飞书的三级能力全绿。真实模型与飞书的串行实测计划见 [f3-live-model-feishu-plan.md](f3-live-model-feishu-plan.md)；现场运行后必须补入可核的 run ID、pack hash、产品 SHA、费用及逐级结果，再更新 `endToEnd`。

## 发现的瓶颈与最小修复

瓶颈：发布前的确定性证据只来自「研发自带测试 + 审计报告文本 + 事件账本」，没有任何组件启动已发布应用并独立验证运行时行为。因此一个自带测试全绿、审计报告写 `PASS`、账本完整的应用，即使存在「非法输入被接受」和「无授权删除」这类功能缺陷，也能进入 `done`。

失败前证据：`test/complexity-tiers.test.ts` 的瓶颈对照用例构造了一个留言板，它的 9 个自带测试全部通过，真实工作流完成并通过 F1 8/8；但独立验收在 `missing_field`（空字段应 400 却 201）、`delete_forbidden`（无 token 应 403 却 200）以及由此级联的 `persisted` 上失败。这证明 F1 与工作流本身无法发现该缺陷，不是测试夹具偶然失败。

最小修复：新增 `delivery-acceptance.ts`，把独立行为验收作为与账本分离的确定性证据；`complexity-tiers.ts` 提供三级验收 spec 与 CLI；测试同时固定「坏应用 `failed` / 修正应用 `passed`」。修复不改变工作流、不新增关口、不触碰 F2 的角色交接代码。

未把独立验收直接接成发布硬门禁：那会改变发布语义、影响 F2 正在处理的工作流与外部 Runtime，且需要单独定义失败后的返工路径。本 PR 只提供可复用的验收能力和证据，接门禁属于后续经协调者排序的改动。

## 2026-12-05 真实模型 + 飞书现场结果（部分）

本轮用当前 active 包 `studio-native-wiki-20261204` 0.1.0（`pack_hash=d53b0caeeaa0e61f3af962e221c94a04d7c5bbf475fc222b669f5266f245c1a7`）在个人测试租户「ai 团队测试」群执行 `case_set=f3-complexity-v1`。CrewOS 真实模型路由为 `opencode-go` / `gpt-6-luna`；执行者 OpenCode 模型为 `opencode-go/deepseek-v4.1-flash`。`mvp-fullstack-crew` 0.2.7 因 `eval_passed=0` 未采用，结果只代表该 active 包。

| 用例 | 交付应用验收 `deliveryVerdict` | 完整链路 `endToEndVerdict` | 现场观察 |
| --- | --- | --- | --- |
| medium | unevaluable | failed | `P-0024` / `e2d63226-0438-4f90-8e7d-cc5af5d4a0be`：范围书与空澄清题已发布，负责人经飞书 UI `/approve P-0024` 通过 `gate_kickoff`；`implement_app` 的模型自带测试硬编码 `/work/outputs/app/server.mjs`，而平台测试沙箱以 `/work` 为根，12/12 测试因模块不存在启动失败。项目费用 `$0.02983792`，无预览租约与容器；未进入独立验收，交付层按口径记 `unevaluable`。 |
| complex | unevaluable | unevaluable | 未启动。medium 在研发节点失败后按安全停止口径终止本轮付费窗口，不盲目重复。 |

关键证据：`design_contract` 首次因 `GATEWAY_VENDOR_RESPONSE_INCOMPLETE` 失败（`$0.00360186`），按计划做一次受控重试后成功；`implement_app`（acp:codex，`30be517e-2439-4cab-97c8-0543f1ea870c`）产物哈希 `bb9bd43bc4dffe237b602fadc65011ea98e4948aa6680f124cf7a02750849c27`。失败属于模型生成测试的路径错误，不是 Docker/探针基础设施故障，故未记为可重试故障。现场结果详见[真实模型与飞书计划](f3-live-model-feishu-plan.md#2026-12-05-现场执行结果deepseek-v41-flash-接管)。

因此本轮不能用任何 `passed` 更新 `endToEnd`；`delivery` 也没有新的通过项。medium 的完整链路失败同时说明：即使团队包结构兼容，模型仍需要明确的“测试沙箱根目录”契约，后续应在包说明或 ACP 角色引导中补齐并用评测固定。

## 明确未测边界

以下在完整链路中不是 `passed`，`endToEndVerdict` 一律为 `unevaluable`：

- 真实模型执行：本结果用确定性夹具执行器，不证明模型能生成这些应用；能力边界与实测计划见 [f3-live-model-feishu-plan.md](f3-live-model-feishu-plan.md)。
- 真实飞书：已在个人测试租户「ai 团队测试」群创建 `P-0024`，并通过飞书 UI 完成 `/new`、范围书与空澄清题发布、`gate_kickoff` 的 `/approve`；但审计、交付文档同步和负责人终审未触发，卡片自动投递与读回也未验证。
- 真实 Docker 预览：未用 `DockerPreviewManager` 启动交付应用，未验证只读挂载、tmpfs、健康探针和网关路由。
- 探针机制已在临时合成 fixture 上通过真实 guest rootless daemon 烟测（网络、固定镜像、只读/非 root/caps/NNP/资源限制、事件与清理均核验）；真实生成应用、medium/complex 题面、真实预览网关网络和跨重启持久化仍未验证，见[实测计划](f3-live-model-feishu-plan.md#真实-guest-rootless-探针烟测)。
- 浏览器与前端交互：只检查服务端返回的 HTML 标记与 API，未执行浏览器脚本或视觉验收。
- 重启持久化只在同一临时数据目录内验证应用层「重启后读回」；Docker 预览的 `/tmp/crewos-data` 为 tmpfs，跨容器重建的持久性未验证。
- 安全验收器本身不是安全边界：它在临时副本中以当前用户身份运行受信任夹具，仅用于离线评测；真实不可信代码仍须进入 Docker 沙箱。真实 Agent 产物的 HTTP 验收走 `eval:probe` 的隔离探针容器，见[实测计划](f3-live-model-feishu-plan.md)。

## 与 F1、F2 的关系

- F1 是佐证基线，不是普通成功链的默认门槛：离线测试仍可断言夹具的 F1 8/8，但真实窗口只取本轮适用 Case 的 F1 证据。未触发的审计 `BLOCK` 或负责人终审打回记 `unevaluable`，不记 `failed`，也不要求 8/8 才能判成功。`deliveryVerdict` 由该级 `AcceptanceSpec` 决定；`endToEndVerdict` 还需真实模型、飞书与审批证据。F1 的 `F1-02` 依赖 `agent_tool_call.roleId`；夹具已按 `node→role` 补齐，真实 `ModelToolExecutor`/OpenClaw/ACP 本就携带。
- F2 风险：本 PR 只新增 `apps/server/src/eval/`、`package.json` 脚本、测试和文档，不修改 `engine/workflow.ts`、`agents/`、`gateway/`。如 F2 同时改动 F1 文档或包内工作流，应在合并时以本页的三级口径为准，不改本 PR 的验收 spec。
- 若后续要把独立验收升级为发布硬门禁，需复评：失败后的返工目标、审计与验收的职责边界、以及外部 Runtime 的产物可见性；这三项属于 F2/F4 的接口范围。
