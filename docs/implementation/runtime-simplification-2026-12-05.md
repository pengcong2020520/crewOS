# 运行时精简与退场决策 · 2026-12-05

维护者决定将角色执行层收敛到 Pi 与后续 Codex Harness。原始规范中的模块 04 Gateway 角色桥和模块 12 原生编码桥插槽不再维护，其专用源码、SDK、套接字桥、脚本、数据表、配置入口和测试一并删除。原始规范保留在[需求原文](../source/00-总览导航与阅读索引.md)，历史验收保留在[归档](../archive/acceptance/)；它们记录当时状态，不作为现行安装说明。

## 为什么偏离原始规范

旧桥接需要独立的进程、协议、版本、沙箱和账本适配，且不是默认在线团队包的必需依赖。Pi 已具备轻量角色执行器和持久 attempt；计划中的 Codex Harness 直接承接重型工程任务。维护两套角色桥会增加配置、隔离和费用核验的重复路径。

## 本次变更与后续顺序

1. Step 4（2026-12-05）删除模块 04 旧桥及其依赖、数据库专用会话表和准入配置；Wiki 人工锁定块统一使用 `crewos:human:start/end`，保护机制继续有效。
2. Step 5（2026-12-05）删除手写 Messages 角色执行器，默认团队包与评测改由 Pi 经网关运行。
3. Step 6（2026-12-06）彻底删除原生编码桥运行时（原模块 12），见下节。
4. 停用从原始规范覆写仓库文件的 `extract:source` 命令及脚本。原文中的旧运行时声明与已删除的数据库表会被原样写回；原始需求只供阅读，当前可执行资产由代码与包文件维护。
5. 后续 Step 7 接入 Codex Harness：为重型研发角色新增 `runtime: codex`，复用 `heavy` 车道、持久 attempt、父进程 broker 与出口记账件；接入前须另行离线与现场验收。

## Step 6 · 删除原生编码桥运行时（2026-12-06）

- **删除范围**：角色代理目录下的全部运行时专属源码、人工核账模块、Unix 域套接字桥脚本及两份容器预检脚本、实模预检脚本、全部专属单元测试；协议 SDK 与其固定编码代理两个依赖包已从 `package.json` 与锁文件移除，`runtime:reconcile` 命令一并删除。
- **保留范围**：`model-response-broker.ts` 继续作为 Pi 的父进程中转，其 `ACP_BROKER_*` 拒绝码是已落盘回执与 attempt 的线上标识，保持不变；`external-role-context` / `external-role-wiki` 是与运行时无关的角色上下文组件，供后续 Codex Harness 复用；Bifrost、出口账本、`model-chat.ts`、forge-eval 与 `LocalHarnessExecutor` 未改动。
- **准入与协议**：`validateCrewDefinition` 的运行时白名单暂为 `harness` 与 `pi`；`runtimeCapabilities`、`serviceRuntimeCapabilities`、`externalRuntimeSelection` 与宿主清单校验只承认 `pi`。原先针对原生桥的 `agentLimits.maxToolCalls` 静态拒绝规则随运行时删除，字段继续供 Pi 与 harness 使用。
- **配置**：原生桥的运行时目录变量与它专用的 `MODEL_*` 路由校验已删除。`MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_NAME` 仍可被 `crewpack eval` 直连 Promptfoo 的评测配置读取，因此保留在配置参考中；业务与管理员服务不读取它们。
- **数据库**：`CrewDb` 启动时幂等删除已退役的人工核账表 `runtime_attempt_reconciliations`；`projects`、`project_events`（含历史 `runtime_attempt_reconciled` 费用事件）与 `runtime_attempts` 保留。由此带来的行为变化：任何 `running` 或 `unknown` 的 attempt 都会持续阻断负责人 `/retry`，不再有核账后放行的路径；此前已核账的项目如仍有 `unknown` attempt，同样按阻断处理。
- **车道**：并发车道 `heavy_acp` 更名为中性 `heavy`（容量 3）；当前所有已准入角色走 `standard`，`heavy` 留待 Step 7。
- **团队包**：标杆包 `fullstack-product-crew` 升至 `1.0.3`，`fullstack-builder` 改为 `pi`；该包仍为 `reference-only`。内置包 `mvp-fullstack-crew` 的研发角色 SOUL 首句仍提到旧运行时名称，因修改会改变已发布包哈希，本步未动。
- **守卫**：`scripts/check-removed-runtimes.mjs` 新增第三个退役守卫，禁止旧运行时的文件名、SDK 包名、运行时标识与环境变量回流；`scripts/resident-db-reset.mjs` 把它列为退役运行时并继续在保留的团队包快照中标记相关引用。
- **功能评测**：`functional-baseline.ts` 删除对旧运行时匿名原生工具事件的不可判定分支；历史证据报告不受影响。

本次验证只覆盖离线构建、测试、CI 与候选包检查。服务启动时的表删除属于线上运行路径，guest、飞书和活库清理均未在本 PR 验收。
