# 统一模型网关选择与模型清单 · 2026-12-05

## 决定

CrewOS 以 Bifrost 作为统一模型网关。运行时未来只使用网关地址和按 attempt 签发的访问令牌；真实供应商密钥留在网关。CrewOS 按角色、用途和场景选择模型，Bifrost 负责协议转换和访问控制。第一版只接 OpenCode Go 的 `gpt-6-luna`，无备用链；没有可核对供应商费用凭证的服务商不得进入清单。本决定替代模块 06 早期的 CC Switch 候选路线，不改变 `docs/source/` 的原始规范。

选择 Bifrost 是因为维护者的另一个仓库 [learn-codex-harness](https://github.com/pengcong2020520/learn-codex-harness) 已有版本化模型清单、配置生成、网关健康检查及容器接法可供对照；CrewOS 不再另造路由与协议转换服务。本轮只交付清单和纯函数路由，**网关尚未部署，也没有运行时接入**。

## 本机合成验证与证据层级

2026-12-05 在独立 Colima 默认 profile，以参考仓锁定的 `maximhq/bifrost:v2.4.0@sha256:a1c90607dcfd13c1fb2f9476ceb3bb24407a50ade7fdf3e61a59fb42b09e5c57`、Codex App Server 0.172.0 与本机假 OpenCode Go Responses 服务做协议探测；密钥与费用均为合成值，未请求真实付费模型。假上游返回 input 17、output 4、total 21、cached 3、reasoning 2、`usage.opencode.list_cost=0.012345`。以下是**本机合成实测**，不是 CrewOS 沙箱、飞书或 guest 现场验收。

| 探测 | 观察 | 对方案的约束 |
| --- | --- | --- |
| 单服务商、单密钥、无 fallback、`max_retries=0` | 正常、上游 503、网关 2 秒超时各外发 1 次；上游读完请求即断连时外发 **3 次**，入口回 502 | 配置重试为 0 仍不能保证逐次物理外发；断连后不能按“一次入口请求”推定费用 |
| Responses 流式与非流式 | token 细项保留；普通 `usage` 丢失 `opencode.list_cost`；`send_back_raw_response=true` 后，非流式 `extra_fields.raw_response` 对象和流式同字段字符串二次解析都取回 `0.012345` | 记账必须解析原始供应商回包，不能使用 Bifrost 自算费用或普通 `usage` 代替凭证 |
| Codex App Server 0.172.0 | `initialize → thread/start → turn/start → turn/completed` 经 Bifrost 完成，假上游命中 1 次 | 仅证明该版本在合成 Responses 协议层可用，不证明 CrewOS 执行器或工具围栏 |
| 动态虚拟密钥 | 创建 200、一次请求上限后第二次 429、吊销 403、过期 403、无密钥 401；project/node/role/attempt 元数据最终出现在日志 | 可用于 attempt 访问控制；美元预算虽可配置，未证明会按供应商 `list_cost` 扣减 |
| 日志、网络与内存 | 请求结束后 1.5 秒查日志仍为 0，随后可见元数据；内部网络容器可访问 Bifrost，访问 `example.com` 失败；空闲约 60 MiB，30 并发抽样峰值约 61 MiB | [Bifrost 内建日志](https://github.com/maximhq/bifrost/blob/transports/v2.4.0/docs/features/observability/default.mdx)明确异步；同一 Colima 的 DNS 也故障，外网失败不能单独证明网络隔离；资源数字不是 guest 测量 |

[Bifrost v2.4.0 插件文档](https://github.com/maximhq/bifrost/blob/transports/v2.4.0/docs/plugins/getting-started.mdx)提供每 provider attempt 的 PreLLM/PostLLM 钩子，但动态插件需要另行编译的构建，官方默认镜像没有本轮已实测的同步持久化插件；即使有该钩子，还须解释断连 3 次物理外发如何逐次记账。钩子能否获得完整原始费用字段、是否能在返回前 `fsync`、如何禁止底层断连重发，**均未证实**。本地价格表为空对象，仅用于隔离外部价格表下载依赖，不能据此验证 Bifrost 的美元预算。

## 账本门禁与分步接入

模型清单后的部署 PR 提供 Bifrost Compose 与启动检查，配置与日志库使用持久存储，不使用参考仓临时 `tmpfs` 做 CrewOS 账本；管理密钥不发给模型容器。原始供应商回包只为提取 `list_cost` 受控留存，实施时须脱敏并限定保留范围。该 PR 不切流量，也不在 guest 安装或启动服务。

随后单独证明：**每次物理外发前持久 intent、逐次 `fsync` 回执、断连不多发、费用凭证可核对、unknown 不自动重派、预算阻断及重复回执不重复扣费**。在这些断言通过前，Messages、群聊、评测、OpenClaw、Pi、Codex harness 不接付费网关流量。维护者已决定在 Bifrost 与上游之间加入 CrewOS 出口记账件，复用现有 `model-response-broker.ts` 的记账逻辑；能否满足门禁在账本 PR 中实证，本 PR 不实现。Pi 的持久 attempt 已随 [PR #95](https://github.com/pengcong2020520/crewOS/pull/95) 合入 main，后续切换在其基础上进行。

本轮模型清单只声明 `providers`、`models`、`purposes`、`routes`、`scenes`、`fallbacks`、`verified` 及角色覆盖。`roleModels.fullstack-builder` 对应当前服务中的 `MODEL_BUILDER_NAME` 覆盖点，但当前服务继续读旧变量；清单不含供应商密钥。清单校验用已审核的供应商费用回执契约做准入，新增供应商须先补独立凭证证据和校验规则，再进入运行时。

清单的 `verified` 是条目人工核对日期，**不是**本 PR 已请求真实模型或确认生产费用回执的证明。清单 PR 清空 `dist/` 后的完整离线回归为 `npm test` 781/781；没有 Bifrost 部署、沙箱、飞书或付费模型验收。
