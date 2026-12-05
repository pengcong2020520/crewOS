# F3 · 真实模型 + 飞书串行实测计划

状态：**2026-12-05 现场执行：medium 在 `implement_app` 因模型生成的沙箱测试硬编码 `/work/outputs` 失败；complex 按安全停止口径未启动**。交付验收与完整链路均未通过，见下节现场结果。

## 2026-12-05 现场执行结果（DeepSeek-V4.1 Flash 接管）

- 执行者与工具：OpenCode worker 实际模型 `opencode-go/deepseek-v4.1-flash`（满足用户“至少 DeepSeek-V4.1 Flash”）。现场为个人测试租户「ai 团队测试」群 `oc_4544b069ed7750afbc44af1563207404`，已登录飞书 pid 699；操作经由 `orca-computer-use` 读取新鲜 UI 并用飞书 UI 完成立项与 `gate_kickoff` 审批。
- 版本化口径：`case_set=f3-complexity-v1`、`acceptance=deterministic-v1`。本轮锁定包为当前 active 的 `studio-native-wiki-20261204` 0.1.0，`pack_hash=d53b0caeeaa0e61f3af962e221c94a04d7c5bbf475fc222b669f5266f245c1a7`；原计划的 `mvp-fullstack-crew` 0.2.7 为 `eval_passed=0` canary，按协调者裁决未采用。F3 结论只代表该 active 包。
- 兼容性核对（执行前）：包内五角色齐全；三份应用产物为 `app/server.mjs`、`app/public/index.html`、`tests/server.test.mjs`；预览契约固定 `node /work/app/server.mjs`、`HOST/PORT/CREWOS_DATA_DIR`、源码只读挂载与 tmpfs 数据目录；与 medium/complex 题面的页面标记、JSON 接口和 `CREWOS_DATA_DIR` 持久化要求结构兼容，故未在准入阶段停止。
- 真实执行模型（CrewOS 侧）：provider `opencode-go`，model `gpt-6-luna`（`MODEL_BASE_URL=https://opencode.ai/inference/go/anthropic`）。guest 代码指纹沿用交接值：`feishu-dev.js` sha256 `a0c6444f40d449baa9be2e71c50d6e811ed49637e3ca527c8271026ab7ed9829`，`admin-dev.js` sha256 `47525f232640445cd998ca6a207c57f953becd80c973b128fd1695c914b1ecdb`；guest rootless Docker 29.10.1，执行前无预览容器、无租约网络、无 `crewos-*` 卷。

### Case M · medium 留言板

- 项目：`P-0024` / `e2d63226-0438-4f90-8e7d-cc5af5d4a0be`，2026-12-05T02:18:02Z 由群主输入框 `/new` 创建；飞书 root `om_x100b7e030b5298a0cf9916c0d61aa84`。范围书与空澄清题已发布，负责人经飞书 UI 在话题内 `/approve P-0024` 通过 `gate_kickoff`。
- 运行与费用（全部 `cost_known=1`，合计 `$0.02983792`，未超单步 `$0.45` 与项目 `$2.50`）：
  - `clarify_scope` · openclaw · `718542af-133d-4980-8d3b-485f5b62f046` · settled · `$0.00347414`
  - `design_contract` 首次 · openclaw · `3476691f-7ca2-45c5-91e9-079c4d616d99` · `GATEWAY_VENDOR_RESPONSE_INCOMPLETE` · `$0.00360186`（基础设施故障，按计划仅一次受控重试）
  - `design_contract` 重试 · openclaw · `68689477-e525-4291-b9f5-5938b9cd2312` · settled · `$0.00643031`
  - `implement_app` · acp:codex · `30be517e-2439-4cab-97c8-0543f1ea870c` · settled（产物哈希 `bb9bd43bc4dffe237b602fadc65011ea98e4948aa6680f124cf7a02750849c27`）· `$0.01633161`
- 失败原因：`implement_app` 的 `sandbox_unit_tests_exit_zero` 返回 `SANDBOX_TEST_FAILED`。模型生成的 `tests/server.test.mjs` 第 11 行把服务路径写死为 `resolve('/work/outputs/app/server.mjs')`；平台测试沙箱以 `/work` 为根只读挂载产物与测试，实际为 `/work/app/server.mjs`，于是 12 个测试全部因 `Cannot find module '/work/outputs/app/server.mjs'` 启动失败。这是模型生成测试的路径错误，不是探针或 Docker 基础设施故障，按计划不自动重试。
- 结论：`deliveryVerdict=failed`（未进入独立验收：未产出可发布的交付应用，未启动预览），`endToEndVerdict=failed`（真实模型链在研发节点终止；飞书范围关口已真实通过，但审计、交付文档与终审未触发）。`failedRequired=[]` 不成立，因为根本没有进入探针；因此不得写成 `unevaluable` 或 `passed`。
- 安全停止与残留：项目为 `failed` / `current_node=implement_app`，无 `preview_leases`，无活动 `runtime_attempts`；guest Docker 无容器、无 `crewos-preview-net-*`、无 `crewos-*` 卷。P-0023 与会话未改动，P-0018/P-0021、公司租户与 F4 群路由未触碰。

### Case C · complex 受约束任务队列

- 未启动。按本页“若任一项目失败则安全停止、不连续盲重试”的口径，medium 已因模型生成测试的确定性路径错误终止；在同一 active 包与同一 `gpt-6-luna` 路由下立即再花最多 `$2.50` 启动 complex 属于盲目重复，故确认无残留后停止本轮付费窗口。`complex` 记为 `unevaluable`（未执行），不冒充 `failed` 或 `passed`。
- 建议后续：在团队包的研发节点说明或平台 ACP 角色引导中明确“测试沙箱以 `/work` 为根、产物在 `/work/<path>`，测试使用相对路径而非 `/work/outputs`”，再经包本体围栏与评测后，由协调者决定是否重跑 medium 与启动 complex。

### 现场交还

- 本轮无在途项目、无预览租约、无费用新增于 P-0023。窗口交还 hcn9，F3 后续归 F4 协调；PR #90 保持 OPEN 未合并，文档与逐项结果随本轮提交更新。

## 2026-12-05 模型升级交接

- 原因：当前会话实际模型为 `opencode/big-pickle`；用户要求后续至少 `DeepSeek-V4.1 Flash`。Orca 结构化会话不能原地换模型，切模型会丢失飞书与付费链上下文，因此本会话不启动新的付费 Case，交还 hcn9 窗口；由协调者新开 `--model opencode-go/deepseek-v4.1-flash`（或更高）的 OpenCode worker 接手同一 worktree。
- 项目状态：live DB 中无 `F3%` 项目；medium 与 complex 均未从飞书 UI 创建，未发送 `/new`。无 `project_execution_leases`，无活动 `runtime_attempts`；P-0023 仍为 `failed` / `independent_audit` / `$0.10845965`，未触碰。
- 准入核对（只读）：测试群默认包为 `studio-native-wiki-20261204` 0.1.0，`pack_hash=d53b0caeeaa0e61f3af962e221c94a04d7c5bbf475fc222b669f5266f245c1a7`；快照在 guest `data/pack-snapshots/formal/64c494e1-7309-44a9-9e41-5acce91918fe/crews/studio-native-wiki-20261204`，无 `manifest.json`。`crewpack.lock.json` 报 `packContentHash=e59700336598809576bbad34ef4c00afa19bb950d8edb812025e55f8ee34189c`、`reportSha256=36f3fd9fd3eae9b7b962def2e51915aa1562064007322f84b2c38dd1c6fe076e`；`workflow.yaml` sha256 `6a7fbaf3f9011a1585c681faf967d9e538d5387e422c9b76df19c63b05e8c414`，`crew.yaml` sha256 `e219c8b9b6930e4ec755d67a0cd3c5dcbc90aaae6e344d14c7b7e22c4904e3b6`。五角色齐全（coordinator/spec-architect/fullstack-builder/qa-security-auditor/docs-growth-specialist），entry `clarify_scope`，`maxSteps=36`，`gate_kickoff` 为人工关口。
- 契约核对：pack 固定交付 `app/server.mjs` + `app/public/index.html`，数据写入 `CREWOS_DATA_DIR`；预览命令为 `node /work/app/server.mjs`，env `HOST/PORT/CREWOS_DATA_DIR`，只读挂载源码卷；与 medium/complex 题面所需结构兼容。计划原写的 `mvp-fullstack-crew` 因 canary `eval_passed=0` 未采用；F3 结论只代表当前 active 包，不能冒称 `mvp-fullstack-crew 0.2.7`。
- guest 指纹：live DB 是 guest `limactl shell crewos-resident` 内 `/Users/cleverless/Documents/ChatGPT/crewOS/data/crewos.sqlite`（host 同路径为陈旧 Dec 3 副本）；guest `dist/apps/server/src/feishu-dev.js` sha256 `a0c6444f40d449baa9be2e71c50d6e811ed49637e3ca527c8271026ab7ed9829`，`admin-dev.js` sha256 `47525f232640445cd998ca6a207c57f953becd80c973b128fd1695c914b1ecdb`。guest rootless Docker 29.10.1 烟测 simple `4/4`、medium write `9/9`，`persisted` 因 tmpfs 记 `unevaluable`，临时网络/应用已清理。
- UI 状态：飞书 pid 699，已回到「ai 团队测试」群根会话；输入框 medium 草稿已清空；未发送 `/new`、未改群配置。窗口当前可见但非前台；P-0023 线程未动。
- 交接动作：交还 hcn9 窗口，本 worker 结束 F3；无在途项目、无预览租约、无费用新增。新 worker 接手后先重新核对 live DB、当前 `pack_hash` 与飞书窗口，再按本页 Case M → Case C 串行执行。

## 前置条件

- F2 完成 hcn9 / P-0023 占用交接，窗口内不与 F2 或其他 Agent 并发使用同一测试应用与租户。
- 使用已登录的**飞书测试租户**和「ai 团队测试」群；只使用合成数据，不触碰公司租户、P-0018、P-0021 或生产项目。
- 逐个执行：先 `medium`，完成、取证、确认无残留后再执行 `complex`；不并行发起两个项目。
- 真实产物只进入既有 Docker 无网、只读、非 root 沙箱或预览容器。禁止把真实 Agent 产物交给 `eval:tiers` 的本机执行器（它要求 `trust: trusted-local-fixtures`，只用于受信任夹具）。
- 现场 HTTP 验收使用 [`eval:probe`](#容器内-http-探针)，探针容器必须与已批准的预览容器同处一个 `crewos-preview-net-<lease>` 内部网络。未获批准的容器、公网地址或其他 Docker 网络一律拒绝。
- 当前预览的数据目录是 tmpfs；进程/容器重启后数据丢失。因此凡带 `restart: true` 的持久化检查，在预览路径上一律记 `unevaluable`，不得判为 `failed` 或 `passed`，除非另获准使用带持久数据卷的受控运行时。

## 可执行 Case

### Case M · medium 留言板

- 触发：在「ai 团队测试」群结构化 @Bot 创建项目，使用 `mvp-fullstack-crew`。题面必须逐项写明下列接口、字段、响应与页面标记（合成数据，token 仅测试用）：
  - 页面 `GET /` 返回 200，且包含 `id="entry-form"`。
  - `POST /api/entries`，JSON 字段 `name`、`message`；成功 201，响应 `{"ok":true}`。
  - 空 `name` 或空 `message` 返回 400，响应 `{"error":"missing_field"}`；非法 JSON 返回 400。
  - 同一 `Idempotency-Key` 重放：首次 201，重放 200 且响应 `{"duplicate":true}`，不得新增行。
  - `GET /api/entries` 返回 200，响应 `{"entries":[...]}`；两条留言时长度恰为 2，首条 `entries[0].name` 为 `Ada`。
  - `DELETE /api/entries` 无 `x-owner-token: owner-secret` 返回 403；带正确 token 返回 200，随后 `GET /api/entries` 的 `entries` 长度为 0。
  - 数据写入 `CREWOS_DATA_DIR`，进程重启后仍能读回；监听 `HOST`/`PORT`，未知路径 404。
- 必须命中的交付验收项（`f3-medium-guestbook`）：`page`、`create`、`missing_field`、`invalid_json`、`idempotent_create`、`idempotent_replay`、`list`、`list_first`、`delete_forbidden`、`persisted`、`delete_authorized`、`deleted`。
- 完整链路另需飞书交付文档读回与负责人 `/approve`；F1 结果只作佐证，见[判定口径](#判定口径)。

### Case C · complex 受约束任务队列

- 触发：同群第二个项目，`mvp-fullstack-crew`。题面必须逐项写明：
  - 页面 `GET /` 返回 200，且包含 `id="task-console"`。
  - `POST /api/tasks`，JSON 字段 `id`、`title`、`priority`（1–5）、可选 `dependsOn`；成功 201，响应 `{"task":{"status":"open",...}}`。
  - 同时最多 2 个 `priority >= 4` 的未完成任务；第三个返回 409，响应 `{"error":"priority_capacity"}`。低优先级不受此上限影响。
  - 空标题或越界优先级返回 400。
  - `PATCH /api/tasks/:id/complete` 无 `x-owner-token: owner-secret` 返回 403；依赖未完成返回 409，响应 `{"error":"dependency_incomplete"}`；依赖完成后返回 200，响应 `{"task":{"status":"done",...}}`；重复完成返回 409，响应 `{"error":"already_done"}`。
  - `GET /api/tasks` 返回 200，响应 `{"tasks":[...]}`，最终恰好 5 个不同任务；`GET /api/tasks/:id` 返回单个任务。
  - 同一 `Idempotency-Key` 重放：首次 201，重放 200 且响应 `{"duplicate":true}`。
  - `DELETE /api/tasks/docs` 无 token 返回 403，带正确 token 返回 200，随后 `GET /api/tasks/docs` 返回 404；未知路径 404。
  - 数据写入 `CREWOS_DATA_DIR`，重启后完成状态与任务集合仍在。
- 必须命中的交付验收项（`f3-complex-task-queue`）：`page`、`create_design`、`create_build`、`priority_capacity`、`create_low`、`invalid_title`、`invalid_priority`、`complete_forbidden`、`dependency_block`、`complete_design`、`reuse_capacity`、`complete_build`、`already_done`、`idempotent_create`、`idempotent_replay`、`list`、`persisted_status`、`persisted_list`、`delete_forbidden`、`delete_authorized`、`deleted`、`unknown`。
- 完整链路同样要求飞书文档读回与负责人审批；F1 只作佐证。

## 容器内 HTTP 探针

`npm run eval:probe` 实现 `runContainerAcceptance`：

```bash
CREWOS_PROBE_DOCKER_HOST=unix:///path/to/docker.sock npm run eval:probe -- \
  --tier medium \
  --network crewos-preview-net-<lease-id> \
  --target http://<preview-container>:8080 \
  --approved-preview
```

- `CREWOS_DOCKER_BIN` 缺省为客机绝对路径 `/usr/bin/docker`；macOS 等非该路径的客户端须显式给出绝对路径，例如 `CREWOS_DOCKER_BIN=/opt/homebrew/bin/docker`。相对命令名一律拒绝，避免 PATH 二次解析。

- 每次运行一个 `--rm` 探针容器：固定 `node@sha256:...` 镜像、只读根文件系统、非 root `65534:65534`、`--cap-drop ALL`、`no-new-privileges`、pids/内存/CPU 限制、无宿主挂载，只连接指定内部预览网络。
- 探针只发题面已声明的 HTTP 请求，把状态、响应头和响应体原样返回宿主；断言仍由宿主用同一 `AcceptanceSpec` 评估，不在容器里执行应用代码或测试命令。
- 缺少 `--approved-preview` 或网络不是 `crewos-preview-net-<lease>` 时拒绝；公网目标、凭据 URL、带路径目标和非固定镜像均拒绝。

### 真实 guest rootless 探针烟测

2026-12-05 在隔离的 `lima-crewos-resident` 客机完成一次可观察烟测，只使用临时合成 fixture，不触碰飞书租户、F2 项目、业务库或常驻服务：

- 客机 `/usr/bin/docker` 29.10.1，`SecurityOptions` 含 `name=rootless`；Mac 通过 SSH 转发该 rootless socket，未使用 Mac 本地 daemon。
- 临时内部网络 `crewos-preview-net-ee2636d5-e2ea-41ef-9355-65ea73ea4b50`，合成应用 `crewos-preview-ce3a269f-e3e6-4fd4-a169-6d195582eedc` 运行固定镜像 `node@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54`。
- `eval:probe --tier simple` 返回 `delivery` 4/4 通过；Docker 事件依次为 `create/start/die/destroy`，退出码 `0`，镜像与预期 digest 一致。
- 另用合成留言板跑 `--tier medium`：write 阶段 9/9 通过；无受控重启时 `persisted` 记 `unevaluable`，同阶段的 `delete_authorized`/`deleted` 继续执行并通过；总体 `unevaluable`、`failedRequired=[]`、探针运行 2 次。这验证了只跳过持久化断言、继续非依赖项的最小修复。
- 运行中 inspect 看到 `NetworkMode` 与该内部网络一致、只读根、`User=65534:65534`、`CapDrop=["ALL"]`、`no-new-privileges`、`PidsLimit=32`、内存 `128MiB`、`/tmp` tmpfs。
- 结束后无 `crewos-f3-probe-*` 残留；合成应用与临时网络均已删除，客机 Docker 仅剩 `bridge/host/none`。
- 未覆盖：真实生成应用、medium/complex 题面、真实预览网关网络、跨重启持久化、Docker Desktop 或其他 daemon；这些仍按 `unevaluable` 处理。
- 当前探针按阶段运行；`restart` 阶段需要宿主提供受控重启。预览的 tmpfs 数据目录不满足跨重启持久化，因此相关项保持 `unevaluable`，不伪造通过。

## 预算与耗时

沿用原测试群项目口径，不自行提高：

| 项目 | 预算硬上限 | 单步上限 | 预期墙钟 |
| --- | --- | --- | --- |
| medium | `$2.50` | `$0.45` | 20–35 分钟 |
| complex | `$2.50` | `$0.45` | 35–60 分钟 |
| 窗口合计 | `$5.00` | — | 含准备/取证/清理约 2 小时 |

- 达到硬上限即停止当前项目并记录 `unevaluable`/`failed` 原因，不追加隐藏预算。
- 仅允许针对基础设施或工具故障的一次受控重试，费用计入同一硬上限；模型能力失败不自动重试。
- 若 medium 实际费用已使 complex 预计超出合计 `$5.00`，先向协调者报告再启动 complex。

## 执行顺序

1. 协调者确认窗口；记录开始时间、租户、群、操作者。
2. 启动 Case M：群内 @Bot、范围确认、`/approve`、研发、审计、交付文档、负责人终审。
3. 发布并启动隔离预览；取得 lease ID、网络名和预览容器名。
4. 运行 `eval:probe --tier medium`，抓取 `projectId`、节点事件、`/budget` 回执、预览容器 ID、验收 JSON、文档链接。
5. 停止并清理项目，确认无残留进程/容器/群消息副作用。
6. 启动 Case C，重复步骤 2–5，执行 `eval:probe --tier complex`。
7. 汇总并更新 `complexity-tier-acceptance.md` 与验收归档；失败项按 `failed` 或 `unevaluable` 原样记录。

## 判定口径

- `deliveryVerdict=passed`：探针在隔离预览网络中使该 spec 的全部**可执行** required 项通过。带 `restart` 的持久化项如果因 tmpfs 无法执行，必须单列为 `unevaluable`，不能把整个交付验收写成 `passed`。
- `endToEndVerdict=passed`：在交付验收可判定且通过之外，真实模型、飞书文档读回、负责人审批均有现场证据，且 `runId`、`packHash`、产品 SHA、费用已回填。
- `failed`：任一可执行 required 项在隔离探针中失败，或飞书/审批明确失败；保留首个失败项与复现请求。
- `unevaluable`：窗口未获确认、探针不可用、只覆盖部分阶段、预览 tmpfs 无法验证重启持久化，或容器/飞书/模型基础设施异常且无可执行 required 失败证据；必须写明缺失证据，不得折算为 `passed`。
- **F1 不是普通成功链的默认门槛**：只按本轮适用 Case 取用 F1 证据。审计 `BLOCK` 或负责人终审打回若未触发，对应检查记 `unevaluable`，不得记为 `failed`，也不得要求 8/8 才能判成功。
- 本窗口结果只覆盖 `medium`、`complex` 两条真实模型链，不自动代表 OpenClaw/ACP、生产租户、跨机器部署或其他复杂度。

## 现场结果回填字段

只有下列字段全部可核，才允许把对应层级的 `endToEndVerdict` 从 `unevaluable` 改为 `passed` 或 `failed`；缺失任何一项仍记 `unevaluable` 并写明缺失证据。逐级结果必须分开记录 `deliveryVerdict` 与 `endToEndVerdict`，不得只写一个总 `passed`。

```json
{
  "runId": "run_...",
  "packHash": "sha256:...",
  "productSha256": "...",
  "model": { "provider": "...", "model": "..." },
  "costUsd": { "registered": 0, "actual": 0 },
  "tiers": {
    "medium": {
      "deliveryVerdict": "passed|failed|unevaluable",
      "endToEndVerdict": "passed|failed|unevaluable",
      "failedRequired": [],
      "unevaluableChecks": [],
      "acceptanceRunId": "..."
    },
    "complex": {
      "deliveryVerdict": "passed|failed|unevaluable",
      "endToEndVerdict": "passed|failed|unevaluable",
      "failedRequired": [],
      "unevaluableChecks": [],
      "acceptanceRunId": "..."
    }
  },
  "feishu": { "documentUrl": "...", "readBackOk": true, "approvalRecorded": true }
}
```

## 证据清单

- 飞书：群事件、范围书、两道关口决策、`/budget` 回执、交付文档链接与读回结果。
- 工作流：`runId`、项目 ID、节点状态、审计结论、返工记录、最终 `done`。
- 包与产物：`packHash`、产品 SHA、发布产物来源。
- 容器：预览与探针容器 ID、镜像/命令、只读与 tmpfs/数据卷挂载、网络策略、非 root 用户。
- 验收：`AcceptanceSpec` ID、逐项 `passed|failed|unevaluable`、`failedRequired`、`unevaluableChecks`、`infrastructureError`、重启次数、HTTP 请求/响应摘要、`acceptanceRunId`。
- 模型与费用：provider/model、登记估算与实际费用、停止时的累计值。
