# Step 7 · 直接接入 `@openai/codex` App Server 运行时（`runtime: codex`）

本页记录 CrewOS Step 7 架构偏离与实现契约。原始规范保存在[四册原文](../source/00-总览导航与阅读索引.md)且保持不改；Step 6 的退场记录见[运行时精简决策](runtime-simplification-2026-12-05.md)。

## 1. 为什么用直接 `@openai/codex` App Server 替代原始原生编码桥

原始规范第 12 模块设计的原生编码桥需要额外维护第三方协议适配层、独立 Unix 域套接字桥接脚本、容器预检脚本以及专用人工核账表，维护面大且与 Pi 执行器的统一模型网关路线重复。Step 6 移除该旧桥后，Step 7 直接基于精确锁定的 `@openai/codex@0.172.0` 内置 `app-server` JSON-RPC 2.0 over stdio 协议实现 `runtime: codex`：

- **直接控制生命周期**：通过 `initialize` → `initialized` → `thread/start` → `turn/start` 驱动重型多文件编码任务，在 `AbortSignal` 或 `maxDurationMs` 超时时发送 `turn/interrupt` 并执行有界 `SIGTERM → SIGKILL` 子进程清理。
- **零额外协议胶水**：不引入外部协议 SDK 或 UDS 桥，保持 `npm audit --omit=dev` 为 **0 漏洞**。
- **清晰车道分层**：轻量角色保持 `runtime: pi` 运行在 `standard` 车道（容量 10）；重型编码角色声明 `runtime: codex` 运行在 `heavy` 车道（容量 3），互不阻塞控制面（`control` 车道容量 20）。

## 2. 统一模型网关与出口账本接线（与 Pi 共享）

`pi` 与 `codex` 共享同一套 Bifrost（`127.0.0.1:18080`）+ 出口记账件（`127.0.0.1:18081`）模型网关，均通过 `PiGatewayClient` 申请按 attempt 隔离的短期租约：

1. **租约与虚拟密钥**：`CodexAttemptMeter` 在派发前向出口记账件申请 `callerType: 'attempt'` lease（绑定 `projectId`、`nodeId`、`attemptId`、`maxRequests`、`maxOutputTokens=8192`、`maxRequestBytes=256KiB`、`allowedModels=['gpt-6-luna']` 与有效预算）；Bifrost 模式同时签发只允许 `gpt-6-luna` 的短期虚拟密钥。
2. **严格环境清洗**：Codex App Server 子进程仅收到最小白名单环境变量（`PATH`、`LANG`、`HOME`、`CODEX_HOME`、`CODEX_SQLITE_HOME`、`TMPDIR`、`OPENAI_BASE_URL`、`OPENAI_API_KEY`、`CODEX_API_KEY`），且 `OPENAI_BASE_URL` 指向父进程独占回环中转（`http://127.0.0.1:<port>/v1`），`OPENAI_API_KEY` 为按 attempt 生成的一次性随机 capability token。`BIFROST_*`、`CREWOS_EGRESS_*`、`FEISHU_*`、`MODEL_API_KEY`、真实供应商密钥及 lease 令牌均不进入子进程环境或命令行参数。
3. **逐次记账与防重派**：父进程中转在每次 `POST /v1/responses` 前先 `fsync` 落盘本地 `started` 意图并同步调用 `runtimeAttempt.markDispatched()`，随后携虚拟密钥与 lease 头转发至统一网关，完成时逐次核对出口账本 `completed` 回执中的 `list_cost`、token 与 `rawSha256`。任一请求缺失终态、断连、超限或回执不符即抛出 `outcome: 'unknown'` 的 `RuntimeExecutionError`，由 `DurableRuntimeExecutor` 落库 `state = 'unknown'` 并阻断 `/retry`。

## 3. 工作区隔离、产物校验与静态约束

- **隔离工作目录**：每次 attempt 在角色 `scratch` 下创建私有暂存目录；上游声明产物（`inputs/`）、声明技能（`skills/`）与角色 Wiki（`wiki/`）只读写入，仅 `outputs/` 与 `scratch/` 可写；通过 `buildExternalRoleContext` 与 `createExternalRoleWiki` 注入锁定包上下文并记录 `external_wiki_retrieval` 审计事件。
- **输出与沙箱门禁**：Codex 以 `approvalPolicy: 'never'`、`sandbox_mode: 'workspace-write'` 及禁网配置运行；收集 `outputs/` 时拒绝符号链接、路径穿越、未声明文件、空文件及超限字节。节点声明 `sandbox_unit_tests_exit_zero` 时由 `DockerNodeSandbox` 独立复跑测试（支持有界修复轮次），返回后由 `WorkflowRunner` 完成二次验证、`prepareArtifactRevisions` 防篡改修订提交与人工关口核验。
- **`maxToolCalls` 约束**：Codex App Server 按轮次与模型请求计界而非按内部 shell 子调用计数，因此 `doctorCheckExecution` 与 `CodexAppServerExecutor` 对 `runtime: codex` 且声明 `agentLimits.maxToolCalls` 的节点统一返回 `CODEX_TOOL_CALL_LIMIT_UNSUPPORTED`。

## 4. 诚实验证边界

- **已覆盖（离线 `$0` 证据）**：本地合成 JSON-RPC `app-server` 子进程 + 本地真实 `EgressLeaseStore`/`startEgressLedgerProxy` + 合成 Bifrost 门面端到端验证 `WorkflowRunner`、`heavy` 车道占用、子进程环境变量清洗、Wiki/inputs 挂载、`artifact_revisions` 防篡改提交、精确 `list_cost` 结算、取消中断（`turn/interrupt` + lease 锁止）、未闭合账本阻断 `retryFailed`，以及 `doctor`、`serviceRuntimeCapabilities`、`createExternalRuntimeAdapters` 与 `feishu-dev`/`admin-dev` 宿主准入；另对锁定 `@openai/codex@0.172.0` 二进制执行无网 `--version` 与无模型 JSON-RPC `initialize` 握手检验。
- **未覆盖（留待现场验收）**：本次 PR 未执行任何付费模型调用，未升级 Linux guest 常驻服务，也未在真实飞书群或真实 Docker daemon 现场验收 `runtime: codex` 的完整全栈编码交付。
