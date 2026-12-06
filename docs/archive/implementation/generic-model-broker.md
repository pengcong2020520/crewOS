# 通用父进程模型中转 · 2026-12-05

原始规范在 [docs/source/](../../source/00-总览导航与阅读索引.md) 中以 ACP 描述外部编码角色；原文保持不变。维护者已决定后续删除 ACP，重编码角色改接 Codex App Server。本次只执行第一步：把受管 OpenClaw 已在使用的 ACP 父进程中转抽到 `apps/server/src/agents/model-response-broker.ts`，ACP 与 OpenClaw 都改为引用这一实现。

## 本次边界

- 保留固定 OpenCode Go Responses 地址、`gpt-6-luna`、父进程独占供应商密钥、capability、schema/请求/费用上限和已有拒绝码及请求头。
- 保留每次供应商请求前的 intent、外发前 durable CAS、请求后的回执、`fsync` 与读回核验；只以 `usage.opencode.list_cost` 作为受管中转的费用凭证，不完整时保持 `unknown` 并禁止自动重派。
- ACP 继续使用 `broker_receipts`，OpenClaw 继续使用 `gateway_broker_receipts`；历史 attempt、账单与诊断字段不迁移。旧 `ACP_BROKER_*` 代码和 `CrewOS-ACP/0.2.0` 请求头作为兼容值保留，不能据通用文件名推断协议已切换。
- 不接入 Codex App Server，不删除 ACP，不修改角色团队包、车道或常驻部署。

验证以清理 `dist` 后的离线 `npm test` 为准；通用接线测试分别以 ACP CodeMode 与 OpenClaw Responses 策略使用同一中转入口和本地供应商夹具。真实飞书、付费模型、guest/Lima 与 Docker 现场不在本次验收范围。
