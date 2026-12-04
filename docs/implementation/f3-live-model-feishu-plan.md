# F3 · 真实模型 + 飞书串行实测计划

状态：**待协调者确认独占窗口后执行**。本页只准备可执行 Case、预算与证据口径；未执行前，F3 的真实模型与飞书部分保持 `unevaluable`，不得据离线夹具结果宣称已验收。

## 前置条件

- F2 完成 hcn9 / P-0023 占用交接，窗口内不与 F2 或其他 Agent 并发使用同一测试应用与租户。
- 使用已登录的**飞书测试租户**和「ai 团队测试」群；只使用合成数据，不触碰公司租户、P-0018、P-0021 或生产项目。
- 逐个执行：先 `medium`，完成、取证、确认无残留后再执行 `complex`；不并行发起两个项目。
- 真实产物只进入既有 Docker 无网、只读、非 root 沙箱或预览容器。禁止把真实 Agent 产物交给 `eval:tiers` 的本机执行器（它要求 `trust: trusted-local-fixtures`，只用于受信任夹具）。
- 执行窗口前需评审并落地**容器内验收探针**：在预览容器同一隔离网络、无宿主挂载的一次性容器中，按 `AcceptanceSpec` 发同样的 HTTP 请求并输出 JSON。未落地前，真实产物验收记为 `unevaluable`，不得用本机执行器替代。

## 可执行 Case

### Case M · medium 留言板

- 触发：在「ai 团队测试」群结构化 @Bot 创建项目，使用 `mvp-fullstack-crew`，需求如下（合成数据）：
  - 单页留言板，字段 `author`、`content`；`POST /api/entries` 成功 201，空必填字段 400，非法 JSON 400。
  - 同一 `Idempotency-Key` 重放只创建一条；`GET /api/entries` 返回全部留言。
  - `DELETE /api/entries/:id` 缺少负责人 token 返回 403，带正确 token 返回 200 并立即消失。
  - 数据写入 `CREWOS_DATA_DIR`，进程重启后仍能读回；监听 `HOST`/`PORT`，未知路径 404。
- 必须命中的验收项（`f3-medium-guestbook`）：`page`、`create`、`missing_field`、`invalid_json`、`idempotent_create`、`idempotent_replay`、`list`、`list_first`、`delete_forbidden`、`persisted`、`delete_authorized`、`deleted`。
- 同时要求 F1 `f1-functional-v1` 8/8 `passed`，飞书交付文档可读回，负责人 `/approve` 后项目 `done`。

### Case C · complex 受约束任务队列

- 触发：同群第二个项目，`mvp-fullstack-crew`，需求如下（合成数据）：
  - 任务字段 `id`、`title`、`priority`（1–5）、可选 `dependsOn`；`POST /api/tasks` 创建，空标题或越界优先级 400。
  - 同时最多 2 个 `priority >= 4` 的未完成任务，超出返回 409；低优先级不受此上限影响。
  - 依赖未完成时完成操作返回 409；依赖完成后可完成；重复完成 409；完成后释放高优先级容量。
  - 同一 `Idempotency-Key` 重放不重复创建；`GET /api/tasks` 与 `GET /api/tasks/:id` 一致。
  - 完成/删除需要负责人 token，缺失 403；数据重启后完成状态与任务集合仍在；未知路径 404。
- 必须命中的验收项（`f3-complex-task-queue`）：`page`、`create_design`、`create_build`、`priority_capacity`、`create_low`、`invalid_title`、`invalid_priority`、`complete_forbidden`、`dependency_block`、`complete_design`、`reuse_capacity`、`complete_build`、`already_done`、`idempotent_create`、`idempotent_replay`、`list`、`persisted_status`、`persisted_list`、`delete_forbidden`、`delete_authorized`、`deleted`、`unknown`。
- 同样要求 F1 8/8 `passed`、飞书文档读回与负责人审批。

## 预算与耗时

参考上一轮真实联调：单条 medium 规模项目登记估算 `$1.0073 / $2.50`。本轮按更大余量设硬上限。

| 项目 | 预算硬上限 | 单步上限 | 预期实际 | 预期墙钟 |
| --- | --- | --- | --- | --- |
| medium | `$3.00` | `$1.00` | `$1.0–1.8` | 20–35 分钟 |
| complex | `$5.00` | `$1.50` | `$2.0–3.5` | 35–60 分钟 |
| 窗口合计 | `$8.00` | — | `$3.0–5.3` | 含准备/取证/清理约 2 小时 |

- 达到任一硬上限即停止当前项目并记录 `unevaluable`/`failed` 原因，不追加隐藏预算。
- 仅允许针对基础设施或工具故障的一次受控重试，费用计入同一硬上限；模型能力失败不自动重试。
- medium 实际费用出来后，若 medium 实际 + complex 预计下限超过 `$8.00`，先向协调者报告再启动 complex。

## 执行顺序

1. 协调者确认窗口；记录开始时间、租户、群、操作者。
2. 启动 Case M：群内 @Bot、范围确认、`/approve`、研发、审计、交付文档、负责人终审。
3. 发布后启动隔离预览；在容器内探针执行 `f3-medium-guestbook`；抓取 `projectId`、节点事件、`/budget` 回执、预览容器 ID、验收 JSON、文档链接。
4. 停止并清理项目，确认无残留进程/容器/群消息副作用。
5. 启动 Case C，重复步骤 2–4，执行 `f3-complex-task-queue`。
6. 汇总并更新 `complexity-tier-acceptance.md` 与验收归档；失败项按 `failed` 或 `unevaluable` 原样记录。

## 判定口径

- `deliveryVerdict=passed`：隔离容器中对应 spec 的全部 required 项通过；这是交付应用层结论，不等于完整链路通过。
- `endToEndVerdict=passed`：在 `deliveryVerdict=passed` 之外，F1 8/8、真实模型、飞书文档读回、负责人审批均有现场证据，且 run ID、pack hash、产品 SHA、费用已回填。
- `failed`：任一 required 项在隔离容器中失败，或 F1/审批明确失败；保留首个失败项与复现请求。
- `unevaluable`：窗口未获确认、探针未落地、容器/飞书/模型基础设施异常且无 required 失败证据；必须写明缺失证据，不得折算为 `passed`。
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
      "acceptanceRunId": "..."
    },
    "complex": {
      "deliveryVerdict": "passed|failed|unevaluable",
      "endToEndVerdict": "passed|failed|unevaluable",
      "failedRequired": [],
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
- 容器：预览与探针容器 ID、镜像/命令、只读与 tmpfs 挂载、网络策略、非 root 用户。
- 验收：`AcceptanceSpec` ID、逐项 `passed|failed`、`failedRequired`、`infrastructureError`、重启次数、HTTP 请求/响应摘要、`acceptanceRunId`。
- 模型与费用：provider/model、登记估算与实际费用、停止时的累计值。
