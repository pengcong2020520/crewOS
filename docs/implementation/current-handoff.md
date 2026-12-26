# 当前交接 · Pi 与 Codex 双运行时

本页记录当前代码路线。原始产品规范保存在[四册原文](../source/00-总览导航与阅读索引.md)，过去的现场证据保存在[历史验收](../archive/acceptance/)；两者不代表当前分支已部署到 Linux guest。

## 当前代码

- **轻量 3 元组模型解耦（Phase 1 · PR-1）**：模型清单、Bifrost 配置生成、出口记账件、`PiAgentExecutor`、`CodexAppServerExecutor`、`model-chat` 与评测链已解除对 `opencode-go` / `gpt-6-luna` / `usage.opencode.list_cost` 的硬编码锁定。任意 OpenAI 兼容端点仅需 `MODEL_BASE_URL`、`MODEL_API_KEY`、`MODEL_NAME`（及可选 `MODEL_CODING_NAME` / `MODEL_CRITIC_NAME` / `MODEL_VISION_NAME` 与单价变量）即可接入；同时支持 Bifrost + 出口账本模式与 `CREWOS_PI_GATEWAY_MODE=direct` 轻量直连出口账本模式，覆盖 `/v1/chat/completions` 与 `/v1/responses`。
- **3 级诚实计费与稳定性加固**：出口账本按 `vendor_receipt` → `configured_rate` → `unpriced_tokens` 结算并落盘 `cost_source`、`finish_reason`、`incomplete_reason`，断流仍严格 fail-closed 为 `unknown`。Codex 对干净的 `max_output_tokens` 截断可正常结算并继续下一轮；沙箱失败事件附带脱敏且 `<= 4096` 字符的 `failureExcerpt`。详见[轻量 3 元组模型解耦记录](lightweight-model-decoupling.md)。
- **五角色生产加固（Phase 1 · PR-2）**：官方团队包 `mvp-fullstack-crew` 在该阶段升级到 `0.3.0`；角色修订为 `0.3.1`，补齐[内置评测集](../modules/20-crewpack-forge.md#内置团队的评测集)后为 `0.3.2`。`coordinator`、`spec-architect`、`qa-security-auditor`、`docs-growth-specialist` 保持 `runtime: pi`，`fullstack-builder` 走 `runtime: codex` 重型车道；`spec-architect` 同步产出 `specs/acceptance.json`，审计角色按 P0/P1 阻断、P2 非阻断收敛。`SharedFactBoard`（`workspace/<projectId>/context/board.json`）汇总已批准决策、就绪来源、未关闭 P0/P1 与产物清单，经 `external-role-context.ts` 同时注入 Pi 与 Codex 上下文。新增审计黑盒预探针、`eval_candidates` 自动脱敏捕获，以及 `CREWOS_CHAT_TIMEOUT_MS`（默认 60000）与 `CREWOS_CHAT_MAX_TOKENS`（默认 1200）。
- 其余内置团队包（`mvp-brief-spec-crew`、`mvp-fullstack-ontology-crew`）及 CrewForge 新建模板保持 `runtime: pi`；标杆参考包 `fullstack-product-crew@1.0.4`（`reference-only`）已将 `fullstack-builder` 设为 `runtime: codex`。业务与管理员服务默认装配 `pi,codex`，并支持通过 `CREWOS_EXTERNAL_RUNTIMES` 按需收窄。
- 模块 04 的旧外部角色桥、手写 Messages 角色执行器和原生编码桥运行时（原模块 12）均已移除并继续由 `scripts/check-removed-runtimes.mjs` 守卫阻止回流。

## 验证与现场边界

2026-12-26 核对的主线基线为 [9eeea62](https://github.com/pengcong2020520/crewOS/commit/9eeea62a07d64235d31560e9ede4b76da2bca1f0)。该提交的 [CI](https://github.com/pengcong2020520/crewOS/actions/runs/51881532486) 和 [候选包构建](https://github.com/pengcong2020520/crewOS/actions/runs/51881532522) 均通过。此记录描述当时的代码和构建结果，不能据此认定常驻环境已升级。

| 链路 | 已进入这次基线的改动 | 现场还要核对 |
| --- | --- | --- |
| 启动与模型 | 两条构建路径带齐网关文件。Pi 保留两类工具编码和澄清选项，供应商会话按上游隔离。 | 用同一合并版本检查运行文件、模型配置、健康状态和工具回执。 |
| 研发与审计 | Codex 只对已计量且明确触顶的输出在原有额度内续写。只有可选断言的验收清单会被拒绝。 | 在真实源码上确认必验项、审计返工、重启读回与最终发布证据相互对应。 |
| 飞书与交付 | 测试用户状态区分有效、可刷新和须重新授权。指挥台的版本比较夹具引用实际快照。 | 用个人测试群完成立项、首关决定、五角色交接、同一份 Docx 读回、终审和预览取件。 |
| 角色与内容 | 已增加角色参考资料的读取范围和剪辑、公众号产物的发布前校验。 | 独立核验实际交付，保留旧项目的团队包快照。 |

早期本机 Ollama 工具调用、历史飞书样本和离线合成回归各自证明了局部能力。判断一次完整交付时，应使用同一项目的运行版本、团队包摘要、逐步费用、产物修订、文档与预览回执。缺失环节单独记录，避免把不同项目的成功片段拼成一次通过。

各模块状态与未验收项见[模块索引](../modules/README.md)。发布前按实际合并版本重新检查构建、部署与运行证据。
