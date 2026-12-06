# 模型网关部署模板

本页是 Bifrost v2.4.0 与 CrewOS 出口记账件的部署契约。自 Phase 1 · PR-1 起，模型清单与网关模板已解除单供应商/单模型锁定，可通过 `MODEL_BASE_URL`、`MODEL_API_KEY`、`MODEL_NAME`（及可选角色覆盖与单价变量）接入任意 OpenAI 兼容上游（含宿主机本地 Ollama `http://host.docker.internal:11434/v1`、vLLM、DashScope、DeepSeek、OpenCode Go 等）；本地开发亦可使用 `CREWOS_PI_GATEWAY_MODE=direct` 直连轻量出口记账件。默认包、群聊、角色讨论和正式评测统一经网关与出口账本运行。付费流量仍须经过 guest 网络、凭据和真实费用现场验收。

## 组成与边界

| 文件 | 用途 |
| --- | --- |
| [`config/models.json`](../../config/models.json) | 唯一模型、路由和费用回执来源声明 |
| [`config/bifrost-pricing.json`](../../config/bifrost-pricing.json) | 本地 Bifrost 估算表；采用 [OpenCode Go 官方价格](https://opencode.ai/inference/go/v1/models)在 2026-12-05 核对的高上下文档位和 12 小时缓存写入价，不能替代供应商 `list_cost` |
| [`scripts/gateway-config.mjs`](../../scripts/gateway-config.mjs) | 生成无真实密钥的 `config.json`、`model-parameters.json`、`pricing.json` |
| [`deploy/model-gateway.compose.yaml`](../../deploy/model-gateway.compose.yaml) | 锁定 Bifrost 镜像、独立记账件、两个持久卷和单向网络隔离 |
| [`deploy/gateway-loopback.Dockerfile`](../../deploy/gateway-loopback.Dockerfile)、[`scripts/gateway-loopback-proxy.mjs`](../../scripts/gateway-loopback-proxy.mjs) | 不持凭据的宿主机回环入口，固定转发至内部 Bifrost |
| [`deploy/egress-ledger.Dockerfile`](../../deploy/egress-ledger.Dockerfile) | 用已构建的 Node 24 产物运行记账件 |
| [`scripts/gateway-check.mjs`](../../scripts/gateway-check.mjs) | 核对清单与文件、运行镜像、健康、网络、挂载和容器内配置 |
| [`deploy/resident-model-gateway.service`](../../deploy/resident-model-gateway.service) | Linux rootless Docker 用户的候选 systemd 用户服务；本 PR 不安装 |

`model-internal` 是 Docker 内部网络；Bifrost 只接该网络，没有公网路由。Docker 对只接内部网络的容器不会实际发布端口，因此不持凭据的 `gateway-loopback` 同时接内部网络和独立的 `model-ingress` 网络，把宿主机 `127.0.0.1:${CREWOS_GATEWAY_PORT:-18080}` 固定转发到 Bifrost `8080`。出口记账件同时接内部网与 `model-egress`，独占真实上游密钥，其控制 API 仅发布到 `127.0.0.1:${CREWOS_EGRESS_PORT:-18081}`。两个宿主端口都只绑定回环地址，Bifrost 仍不能直连公网。后续模型容器只可接 `crewos-model-gateway_model-internal`，不能接 `model-egress` 或默认可出网网络。配置生成目录默认是 `data/model-gateway/generated/`，只含环境变量引用和本地价格；Bifrost 与记账件分别使用持久卷。`gateway-compose down` 不删卷。Docker 的内部网络端口限制见 [Moby 维护者说明](https://github.com/moby/moby/discussions/53256)。

清单中的 OpenCode Go 地址以 `/v1` 结尾；配置生成时 Bifrost 的上游改用记账件服务根地址，因为 Bifrost v2.4.0 转发 Responses 时会自行追加 `/v1/responses`。记账件再向固定的 OpenCode Go `/v1/responses` 发送一次 HTTPS 请求。

出口记账件独占 `MODEL_API_KEY`（兼容 `OPENCODE_GO_API_KEY`）与 `CREWOS_EGRESS_ADMIN_TOKEN`，并配置 `extra_hosts: ["host.docker.internal:host-gateway"]` 以便容器访问宿主机/Lima 本地模型服务（如 Ollama）；Bifrost 只持 `CREWOS_EGRESS_INTERNAL_TOKEN` 与 `BIFROST_SETUP_TOKEN`，不持任何真实供应商密钥。控制 API 用独立管理员令牌签发、查询或取消随机 lease；推理路径同时支持 `POST /v1/chat/completions` 与 `POST /v1/responses`，并要求内部令牌与 lease 令牌。Bifrost 关闭内容日志及 raw response 回显；记账件在有界内存中解析完整 JSON/SSE 终态，按 `vendor_receipt` → `configured_rate` → `unpriced_tokens` 三级诚实结算，并持久保存状态、用量、费用、`cost_source`、`finish_reason`、`incomplete_reason` 与 SHA-256 摘要，原始正文不落盘。Bifrost 的估算金额和异步日志不作为 CrewOS 结算凭证。

## 操作与验收边界

仓库内可运行无密钥、无 Docker daemon 的静态检查：

```bash
npm run gateway:config
npm run gateway:check -- --offline
```

未来在受控 Linux rootless Docker 用户上安装时，先准备权限为 `0600` 的私有 `%h/.config/crewos/model-gateway.env`，声明 `DOCKER_HOST`、`OPENCODE_GO_API_KEY`、`BIFROST_SETUP_TOKEN`、`CREWOS_EGRESS_INTERNAL_TOKEN`、`CREWOS_EGRESS_ADMIN_TOKEN`，按需声明绝对路径 `CREWOS_GATEWAY_CONFIG_DIR` 和回环端口 `CREWOS_GATEWAY_PORT`／`CREWOS_EGRESS_PORT`；不要放进仓库。业务与管理员服务的 `.env.local` 分别设置 `CREWOS_PI_GATEWAY_URL=http://127.0.0.1:18080` 和 `CREWOS_PI_LEDGER_URL=http://127.0.0.1:18081`；如更改发布端口，两个 URL 也须对应更改。三个令牌分别使用独立的随机值。候选启动命令是 `node scripts/gateway-compose.mjs up`，它拒绝非 Linux、rootful 或缺失的 Docker socket，生成配置、启动并执行无模型的检查；`check` 仅查状态，`down` 保留数据卷。部署负责人须在 guest 现场核对 rootless socket、卷权限、双网路由、管理 API 隔离和重启后的库保留，本 PR 没有这类验收。

CI 的 `model-gateway` job 使用合成令牌、合成密钥与本地假 Responses 服务，在独立 Compose 项目通过宿主机回环端口验证锁定镜像、头透传、七项账本门禁，以及 Bifrost 容器的公网／密钥隔离。它不请求真实模型；此前直接连接上游的合成断连出现过三次物理外发，因此 CI 必须验证通过记账件后的完整 502 与严格单发。CI 通过仍不等于 guest 现场部署或真实供应商费用核对。

2026-12-05 候选 `3cb3a3d` 的[CI 运行](https://github.com/pengcong2020520/crewOS/actions/runs/47535582263)输出 `LEDGER_GATE_7_OK`：假上游物理收到请求时，账本已有 `started`、`dispatched=1`，进程查询为 WAL/FULL；JSON/SSE 分别落精确 `list_cost`；假上游读完即断连只命中一次，unknown 后直接请求为 409；低预算零外发，重复回执扣费增量为零。Bifrost 容器仅有内部网络，内部健康检查成功而公网 IP 连接失败，环境无供应商密钥。清 `dist/` 后本地 `npm test` 789/789，[CD candidate](https://github.com/pengcong2020520/crewOS/actions/runs/47535586169)通过；这些均非 guest、飞书或真实付费供应商现场证据。
