---
pageType: concept
id: concept.contract-first-design
claims:
  - id: claim.spec.idempotency
    text: 凡写操作接口未在架构契约层声明业务唯一键或 idempotencyKey，下游研发漏做防重保护的概率超过 80%。
    status: supported
    confidence: 0.98
---
## 契约先行四项硬指标
1. **主键与去重粒度显式化**：每张业务表必须指明自然业务唯一键（如 `(chat_id, root_id)`），禁止仅靠自增 ID 裸奔。
2. **失败契约与正常契约同等详细**：明确区分 `400 参数校验失败`、`403 越权拦截`、`409 状态/乐观锁冲突` 与 `503 上游熔断可重试`。
