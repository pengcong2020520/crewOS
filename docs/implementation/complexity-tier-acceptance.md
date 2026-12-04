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

- `apps/server/src/eval/delivery-acceptance.ts`：通用独立行为验收器。复制已发布产物到临时目录，按交付约定启动 `app/server.mjs`（`HOST`/`PORT`/`CREWOS_DATA_DIR`），按 spec 发 HTTP 请求，支持阶段间重启、状态码/JSON 路径/类型/长度/文本/响应头断言；返回逐项 `passed|failed`、`failedRequired`、`infrastructureError` 和重启次数。
- `apps/server/src/eval/complexity-tiers.ts`：三级任务定义、验收 spec、`evaluateTier`、`summarizeTiers` 与 `eval:tiers` CLI；固定标注 `liveEvidence: unevaluable` 和未测边界。
- `test/complexity-tiers.test.ts`：真实 `WorkflowRunner` + 真实 `CrewDb` + 真实本地 Node 沙箱 + 确定性夹具执行器，跑完三级任务并执行独立验收；另含「坏应用」对照。
- `package.json`：新增 `npm run eval:tiers`。

```bash
npm run eval:tiers -- --artifacts /path/to/workspace/<project>/artifacts --tier medium
npm run eval:tiers -- --artifacts /path/to/workspace/<project>/artifacts --tier all
```

CLI 对已发布产物运行，不访问模型、飞书、Docker 或常驻服务；失败或不可判定返回退出码 2。

## 本次离线结果

运行环境：macOS、Node `v24.17.0`、本地真实 Node 沙箱（`spawn(node --test tests/server.test.mjs)`），确定性夹具执行器代替真实模型。命令：`npm run build && node --test dist/test/complexity-tiers.test.js`。

| 用例 | 结果 | 观察 |
| --- | --- | --- |
| simple | passed | 工作流 `done`；4/4 验收项通过 |
| medium | passed | 工作流 `done`；F1 8/8 `passed`；12/12 验收项通过（含一次审计 `BLOCK` 返工与一次负责人终审打回） |
| complex | passed | 工作流 `done`；F1 8/8 `passed`；22/22 验收项通过；依赖、容量、幂等、鉴权、重启持久化均命中 |
| 瓶颈对照 | passed（测试本身通过） | 坏应用经同一真实链路 `done` 且 F1 8/8 `passed`，但独立验收 `failed`；修正版通过 |

全部 4 个用例通过，`npm test` 需在合并前再跑全量。

## 发现的瓶颈与最小修复

瓶颈：发布前的确定性证据只来自「研发自带测试 + 审计报告文本 + 事件账本」，没有任何组件启动已发布应用并独立验证运行时行为。因此一个自带测试全绿、审计报告写 `PASS`、账本完整的应用，即使存在「非法输入被接受」和「无授权删除」这类功能缺陷，也能进入 `done`。

失败前证据：`test/complexity-tiers.test.ts` 的瓶颈对照用例构造了一个留言板，它的 9 个自带测试全部通过，真实工作流完成并通过 F1 8/8；但独立验收在 `missing_field`（空字段应 400 却 201）、`delete_forbidden`（无 token 应 403 却 200）以及由此级联的 `persisted` 上失败。这证明 F1 与工作流本身无法发现该缺陷，不是测试夹具偶然失败。

最小修复：新增 `delivery-acceptance.ts`，把独立行为验收作为与账本分离的确定性证据；`complexity-tiers.ts` 提供三级验收 spec 与 CLI；测试同时固定「坏应用 `failed` / 修正应用 `passed`」。修复不改变工作流、不新增关口、不触碰 F2 的角色交接代码。

未把独立验收直接接成发布硬门禁：那会改变发布语义、影响 F2 正在处理的工作流与外部 Runtime，且需要单独定义失败后的返工路径。本 PR 只提供可复用的验收能力和证据，接门禁属于后续经协调者排序的改动。

## 明确未测边界

以下不是 `passed`，在报告中一律为 `unevaluable`：

- 真实模型执行：本结果用确定性夹具执行器，不证明模型能生成这些应用。
- 真实飞书：未起群、未发卡片、未同步交付文档、未做负责人现场审批；本轮无共享租户独占窗口。
- 真实 Docker 预览：未用 `DockerPreviewManager` 启动交付应用，未验证只读挂载、tmpfs、健康探针和网关路由。
- 浏览器与前端交互：只检查服务端返回的 HTML 标记与 API，未执行浏览器脚本或视觉验收。
- 重启持久化只在同一临时数据目录内验证应用层「重启后读回」；Docker 预览的 `/tmp/crewos-data` 为 tmpfs，跨容器重建的持久性未验证。
- 安全验收器本身不是安全边界：它在临时副本中以当前用户身份运行交付代码，仅用于离线评测；真实不可信代码仍须进入 Docker 沙箱。

## 与 F1、F2 的关系

- F1 仍是必需基线：F3 的 medium/complex 用例先断言 F1 8/8 `passed`，再断言独立验收通过。F1 的 `F1-02` 依赖 `agent_tool_call.roleId`；夹具已按 `node→role` 补齐，真实 `ModelToolExecutor`/OpenClaw/ACP 本就携带。
- F2 风险：本 PR 只新增 `apps/server/src/eval/`、`package.json` 脚本、测试和文档，不修改 `engine/workflow.ts`、`agents/`、`gateway/`。如 F2 同时改动 F1 文档或包内工作流，应在合并时以本页的三级口径为准，不改本 PR 的验收 spec。
- 若后续要把独立验收升级为发布硬门禁，需复评：失败后的返工目标、审计与验收的职责边界、以及外部 Runtime 的产物可见性；这三项属于 F2/F4 的接口范围。
