# 模型网关部署模板

本页是 Bifrost v2.4.0 的部署契约，**当前未在 guest 安装或接入任何运行时**。模型清单只包含 OpenCode Go 的 `gpt-6-luna`，不配置备用；付费流量须等[逐次账本门禁](../modules/08-durable-workflow.md)通过后才能切换。现有 Messages、群聊、评测、OpenClaw、Pi、ACP 继续走原路径。

## 组成与边界

| 文件 | 用途 |
| --- | --- |
| [`config/models.json`](../../config/models.json) | 唯一模型、路由和费用回执来源声明 |
| [`config/bifrost-pricing.json`](../../config/bifrost-pricing.json) | 本地 Bifrost 估算表；采用 [OpenCode Go 官方价格](https://opencode.ai/inference/go/v1/models)在 2026-12-05 核对的高上下文档位和 12 小时缓存写入价，不能替代供应商 `list_cost` |
| [`scripts/gateway-config.mjs`](../../scripts/gateway-config.mjs) | 生成无真实密钥的 `config.json`、`model-parameters.json`、`pricing.json` |
| [`deploy/model-gateway.compose.yaml`](../../deploy/model-gateway.compose.yaml) | 锁定镜像摘要、持久 `gateway-data` 卷、内外双网和资源上限 |
| [`scripts/gateway-check.mjs`](../../scripts/gateway-check.mjs) | 核对清单与文件、运行镜像、健康、网络、挂载和容器内配置 |
| [`deploy/resident-model-gateway.service`](../../deploy/resident-model-gateway.service) | Linux rootless Docker 用户的候选 systemd 用户服务；本 PR 不安装 |

`model-internal` 是 Docker 内部网络；Bifrost 同时接它和 `model-egress`，没有宿主机端口。后续模型容器只可接 `crewos-model-gateway_model-internal`，不能接 `model-egress` 或默认可出网网络。配置生成目录默认是 `data/model-gateway/generated/`，只含环境变量引用和本地价格；Bifrost 启动时复制到持久卷 `/app/data`，配置与日志分别落 `config.db`、`logs.db`。`gateway-compose down` 不删卷。

清单中的 OpenCode Go 地址以 `/v1` 结尾；配置生成时去掉这一段，因为 Bifrost v2.4.0 转发 Responses 时会自行追加 `/v1/responses`。第 3 个 PR 的出口记账件地址也必须提供服务根地址。

网关容器独占 `OPENCODE_GO_API_KEY` 和 `BIFROST_SETUP_TOKEN`。用户服务、模型容器、预览网关均不接收它们；没有静态虚拟密钥。`send_back_raw_response` 已开启以供下一 PR 提取供应商 `usage.opencode.list_cost`，`disable_content_logging` 关闭内容日志；是否彻底不留原文仍须用真实部署版本核对，不能把配置开关当验收。下一 PR 必须在提取后脱敏并限制原始回包留存。Bifrost 的估算金额和异步日志不作为 CrewOS 结算凭证。

## 操作与验收边界

仓库内可运行无密钥、无 Docker daemon 的静态检查：

```bash
npm run gateway:config
npm run gateway:check -- --offline
```

未来在受控 Linux rootless Docker 用户上安装时，先准备权限为 `0600` 的私有 `%h/.config/crewos/model-gateway.env`，仅声明 `DOCKER_HOST`、`OPENCODE_GO_API_KEY`、`BIFROST_SETUP_TOKEN`，按需声明绝对路径 `CREWOS_GATEWAY_CONFIG_DIR`；不要放进仓库。候选启动命令是 `node scripts/gateway-compose.mjs up`，它拒绝非 Linux、rootful 或缺失的 Docker socket，生成配置、启动并执行无模型的检查；`check` 仅查状态，`down` 保留数据卷。部署负责人须在 guest 现场核对 rootless socket、卷权限、双网路由、管理 API 隔离和重启后的库保留，本 PR 没有这类验收。

CI 的 `model-gateway` job 使用合成 setup token、合成上游密钥与本地假 Responses 服务，在独立 Compose 项目验证锁定镜像、健康、单次正常转发、内部网络不能出公网 IP、无密钥 401、`raw_response` 中的合成费用字段；它不请求真实模型，也不证明断连后单发或生产账本。此前本机合成断连曾出现三次物理外发，因此**该 CI 通过也不允许切付费流量**。
