# ACP Broker 原生短回声与受限实网验收记录（2026-12-02）

## 结论摘要

- **已证实**：在 macOS 本机受限沙箱与单次硬预算 broker 护栏下，原生 ACP（`@agentclientprotocol/codex-acp@2.12.1`，内含 `@openai/codex@0.172.0`；客户端 ACP SDK `2.12.0`）已完成 `initialize` → `gateway authenticate` → `session/new` → `prompt` 闭环，返回严格等于 `ACP_OK` 的虚构短回声（工具事件 `0`、权限请求 `0`），并取得真实供应商费用回执。
- **未验收**：生产 ACP 入口仍返回 `ACP_ONLINE_SANDBOX_UNVERIFIED`。真实工具循环、活动模型取消、飞书 ACP 交互及生产目标主机的文件/网络隔离负测与配置复核及正式接线均未验收，[模块 12](../../modules/12-acp-adapters.md) 状态保持「部分」。
- **测试口径**：以下均为本轮 macOS 本机实测，不可冒称 CI 结果。

## 夹具对照与 `--live` 实网结果

1. **本地协议夹具（默认 `scripts/acp-broker-preflight.mjs`）**
   - 真实启动原生代理，但上游使用本地协议夹具，**夹具零费用不能等同于真实供应商验收**。
   - 最终 snapshot：`attempted=1`、`completed=1`、`unknown=0`、`costUsd=0`、`modelRequests=0`、`echoVerified=true`。
2. **唯一 `--live` campaign（OpenCode Go Responses）**
   - 父进程读取本机既有配置获取模型 key；子进程仅持随机回环 capability 及私有 `HOME`/`CODEX_HOME`/`TMPDIR`，未读取或复制宿主 ChatGPT 会话（本记录不保留任何密钥、用户标识、真实请求正文、capability 或供应商响应原文）。
   - 最终 snapshot：`attempted=1`、`completed=1`、`unknown=0`、`modelRequests=1`、`echoVerified=true`。
   - 持久回执：`inputTokens=11125`、`outputTokens=6`、`cacheReadTokens=0`、供应商 list cost `USD 0.00139355`、balance charge `USD 0`（Go 包含额度）。按供应商 list cost 保守占用预算，**不得将 `balance charge 0` 表述为无成本，亦不可用 ACP `usage_update.used` 上下文计数代替账单**。

## 沙箱、代理路由与请求硬约束

- **macOS deny-default 沙箱**：仅放行 staging 读写、固定 Node/依赖/必要系统库只读、`/etc` literal metadata、两个精确 CFPreferences POSIX 共享内存只读名，以及同 broker 回环端口。实测宿主合成文件、同级目录、符号链接、派生进程的宿主读取及其他回环端口、IPv6 其他端口与公网访问均被拒绝；**不声称已完成所有 IPC 的广泛审计**。
- **代理绕行封闭**：原生系统代理 `1082` 绕行被 OS 拒绝；即使配置 `NO_PROXY` 仍尝试走系统代理，仅在 stage 内关闭 `features.respect_system_proxy` 和 `features.system_proxy_fallback` 亦不足够，最终通过 child 显式 HTTP 代理指向同 broker 端口生效。broker 仅放行自身同 Host 与路径的 origin-form 或字节完全相等的 absolute-form，拒绝外部目标、跨端口、IPv6 URL、userinfo、编码路径、`CONNECT` 及无 capability 请求，且无全局代理更改或额外出口放行。
- **固定端点、白名单与预算核价**：
  - 仅允许单次请求至固定模型 `gpt-6-luna` 与 `POST https://opencode.ai/inference/go/openai/v1/responses`，总 budget/reserve `USD 0.03`、`maxRequests=1`、`maxRequestBytes=57 KiB`（`58368` 字节，原始 JSON 与规范化转发 JSON 双检）、`max_output_tokens=512`、上游 `30` 秒限时；`unknown`/`incomplete` 不重试，其余请求全拒。
  - 拒绝重定向、任意 URL、远端附件、供应商工具、保存 prompt 与会话引用；`tool_choice` 强制 `none`；字段白名单仅允许空或 `reasoning.encrypted_content` 的 `include`，`client_metadata` 限 `32` 项字符串且每项不超过 `1024` 字符并不向供应商转发。
  - 当次核对公开目录定价（[模型列表](https://opencode.ai/inference/go/v1/models)、[推理文档](https://opencode.ai/docs/console/api/inference/)、[Codex 接入文档](https://opencode.ai/docs/console/harnesses/codex)）：标准 `0.1 / 0.5 / 0.25 USD/M`（input/output/cache12h），大上下文最坏 `0.2 / 0.75 / 0.5 USD/M`，不作额外价格保证。脚本按每输入字节 1 token 的保守上界算式 `58368 * 0.5 / 1e6 + 512 * 0.75 / 1e6 = 0.029568 < 0.03` 重新核价后才外发。
- **独占防重放与现场状态**：同会话启动强制 `wx + fsync` 持久独占 claim，已有 claim 或 receipt 拒绝复用。私有证据位于 `data/acp-live-preflight/session.claim` 与 `data/acp-live-preflight/receipts.jsonl`（目录 `0700`、文件 `0600`，均 git ignored）。目前 stage 已清理、campaign 已结束，**接手方不得自动删除 claim 重发**。

## 本机验证与待验收边界

- **本机通过项**：定向 broker 测试 `13/13`、全量 `npm test` `381/381`、`npm run check`、`git diff --check` 均在本轮本机通过；覆盖未知字段、协议目标/权限、预算/字节边界、并发 claim、丢失 usage/knowncost 保留、incomplete 封锁、慢 body 取消及异常 receipt 取消路径。
- **PR 审查与接手关注点**：本次仅验证原生模型受限出口与真实账单回执闭环；进入生产放行前，仍需单独完成真实工具循环、活动模型取消、飞书 ACP 交互、生产目标主机的文件/网络隔离负测与配置复核，以及生产入口接线验收。
