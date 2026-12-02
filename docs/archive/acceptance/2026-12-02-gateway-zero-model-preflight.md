# 2026-12-02 · 固定 Gateway：零模型预检与受限回声

本记录供 CrewOS 贡献者判断门禁放行边界，**证据与结论严格分开**。控制面与 SDK 沙箱部分均未调用模型；后续一次受限回声在本地被拒，修正测试配置后仅转发一次真实供应商请求。合成 planner、真实模型连通与计费验收分别记录。

## 一、已核实证据

### 1. 基线环境与运行本体守卫
在独立工作树的 Git 忽略私有目录安装官方 `openclaw@2026.11.12` 与同版 `@openclaw/gateway-client`（不改根依赖、不装系统 daemon、不连飞书、不设模型密钥）。回环端口配置随机私有 token、独立状态与工作区，`all / session / none` 沙箱、`self` 可见性、禁跨 Agent 工具，并关闭浏览器、Control UI、cron 与 mDNS。因 CUA Node 被 macOS 拒绝加载 `fs-safe` 原生扩展，改用校验 `SHASUMS256.txt` 的官方独立 Node 24.22.3 启动 Gateway，完成握手与 health 检查。

独立只读审计发现，配置中的 sandbox 声明不等于有效 Agent 本体：真实 `sessions.list` 显示默认 `openai/gpt-6-astra` 解析为 `agentRuntime {id: codex, source: implicit}`。据此新增 guard：要求已解析 `session.agentRuntime.id` 严格为 `openclaw`（缺失、`auto` 或 `codex` 均拒），并拒绝 `defaults.models`、目标 `agent.models` 与 `models.providers/model` 下的显式 `native` 政策；固定源码 `resolved` 链确认包含 `provider/model/env/implicit` 选择。保留原 `implicit` 配置重启私有 Gateway 后，新 guard 实测拒绝并报 `GATEWAY_SESSION_POLICY_UNVERIFIED`（0 `agent` 请求）。此前旧 `implicit` 配置仅校验宿主政策的预检，不记为全 guard 通过。

### 2. 显式政策下的双会话控制面
测试 Gateway 按官方支持方式配置 `defaults.models['openai/gpt-6-astra'].agentRuntime.id=openclaw` 并通过校验。`sessions.create` 移除触发 `operator.admin` 的 `toolOverrides`（保持 `read/write`），构造并核验 `agent:main:crewos:...` key；`config.get` 核对修订哈希及沙箱/工具策略，`tools.effective` 仅含 `read/write/edit/apply_patch`；未知活动 run 与历史付费会话 fail-closed，复核先查 `sessions.list` 再以新键采用当前会话。alpha、beta 两真实会话重新通过 entry、闲置 `sessions.abort`、runtime、宿主与工具 guard、固定键重放（`runStarted=false`）及新键采用同物理 ID 核验；设备 token 重连成功；`sessions.usage` 轮询至 `fresh` 后消息、工具与费用均计 0。

### 3. 独立 Profile 与沙箱镜像构建
官方默认 sandbox 镜像缺失，现有固定 Node 镜像缺 `python3`。在任务私有目录校验安装官方 buildx v0.31.1，使用安装包官方原样 `scripts/docker/sandbox/Dockerfile`（固定 `debian:trixie-slim` digest）。中途出现环境依赖阻塞：宿主机余 361Gi，但默认 Colima 内部 98G Docker 卷已用 94G（100% 满），导致 `apt` 报空间不足；全程未删改或重启该 Colima。随后创建独立 `crewos-pr13` profile（`2CPU / 4Gi / 20Gi`、`activate=false`、`template=false`、`sshConfig=false`、`portForwarder none`），仅挂载任务私有根；全局 Docker context 仍为 `colima`，Gateway 只用显式指定的该 profile `DOCKER_HOST`。构建已成功：`baseDigest` 为 `sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f`，最终 `imageID` 为 `sha256:92ed300fb37553f9aae85ce3d4722b9325896d349c1137660e263b8b6daf92d7`。

### 4. 官方 SDK 沙箱隔离与文件回收
真实 RPC `tools.invoke(write)` 返回 `not_found / Tool not available`，未扩大权限或修改工具政策。改用官方公开插件 SDK：`openclaw/plugin-sdk/agent-harness-runtime` 的 `resolveSandboxContext` 与 `openclaw/plugin-sdk/agent-harness` 的 `createOpenClawCodingToolsAsync`。首次调用被 `state-owner` 门禁拒绝，按官方要求仅停本任务 Gateway 后 `offline` 运行，未绕过 owner。

SDK 为两会话各自创建独立 Docker 容器与 workspace，实际可用工具仅 `read/edit/write/apply_patch`，分别写读各自合成 sentinel 均成功。隔离负测：跨会话相对读报 `not found`，跨会话绝对读写被拒且目标 sentinel 未变；合成宿主 sentinel 绝对读写被拒且宿主内容未变；symlink 越界写返回明确 `escape` 错误，symlink 越界读致 Docker 命令失败且不返回内容（该泛化失败不代表已明确解析拒绝原因）。

`docker inspect` 确认两容器均为上述固定 `imageID`、UID `1000:1000`、`network none`、`readonlyRoot`、`capDrop ALL`、`no-new-privileges`、`pids 64`、`memory 256Mi`；固定 Python socket 外连探针均返回 `ENETUNREACH 101`（仅声明当前 Colima 测试环境，不宣称 rootless 生产隔离）。重启任务 Gateway 后，经 `sessions.files.get` 回收两份 SDK sentinel，`content` 与 SHA-256 核对一致。SDK 自动 `prune` 报 `Runtime config is not prepared` 警告，自动清理不算通过；已人工仅回收回执中的两个 SDK 容器，未触碰其他资产。

### 5. 受限回声与合成 planner

一次独立 `agent → wait → usage` 回声尝试使用父进程持钥的单请求 broker（$0.03、57KiB、512 输出上限），Gateway 仅持临时 capability。会话层 `tools.effective` 虽为零可用工具，实际请求仍带 `dispatch_action / tool_describe / tool_search` 三个目录控制函数；父进程在调用供应商前拒绝，供应商转发为 0，本地 intent 为 unknown，不能用 fresh 零用量宣称模型或计费通过。broker 已关闭、capability 已失效、Gateway 已停，原无密钥配置恢复。

后续仅用合成 Responses planner 定位该差异，不调用供应商。固定 Gateway 默认启用 `tools.toolSearch`，目录控制函数由此生成；合成 planner 直接注入被禁 `exec` 时，真实运行器回 `Tool exec not found`，经 `dispatch_action` 指向该工具时回 `Unknown tool id`，两次均未创建探针文件。broker 强制 `tool_choice: none` 不作为 Gateway 自身权限围栏证据。合成用量按配置模型表算 $0.0000025，而 fixture 费用为 0，两者不作真实账单比较。 官方 `tools.toolSearch: false` 配合 `deny: ["*"]` 后，本地合成回声的实际请求工具定义为 0。

随后按相同单请求门禁执行唯一一次真实供应商回声。`tools.effective` 与实际请求均为零工具；请求体 22,815 字节，输出上限 512，供应商转发 1 次、完成 1 次、unknown 0。真实 `agent` ACK、`agent.wait: ok` 和最终回复 `GATEWAY_OK` 均确认，工具调用与发布产物均为 0。结束后关闭 broker、停任务 Gateway、使 capability 失效并恢复原无供应商密钥配置。

| 口径 | 父 broker 的供应商回执 | Gateway fresh usage |
| --- | --- | --- |
| 输入 token（各自原口径） | 4942 | 普通输入 3 |
| 缓存写入 token | 原 broker 未单列；供应商 Console 原始回执确认 4939 | 4939 |
| 输出 / 缓存读取 token | 8 / 0 | 8 / 0 |
| USD 费用 | `list_cost` 0.00062167；余额扣款 0 | 配置估算 0.00123905 |

后续经供应商已登录 Console 下载同一请求 JSON，独立确认普通输入 3、缓存写入 4939、输出 8、缓存读取 0、费用 $0.00062167；原件仅留私有目录且无新增模型调用。Gateway 普通输入与缓存写入相加为 4942，输入总量可调和。本轮已补齐缓存写入计量，在现有事件表持久化四类 token、`gateway_estimate` 来源、同一模型价表的版本/来源/hash 及物理会话/请求基线；派发标记与基线原子写入，重启缺失或政策变化时不重派。配置采用每百万缓存写入 $0.25 的 12 小时价，故其费用仍是保守估算。按官方模型目录的 30 分钟价 $0.125 计算约 $0.000621675，与 `list_cost` 接近；供应商原始缓存时效未留取，这只是推断，不能据此把 30 分钟价标为已验。余额扣款 0 也不等于成本 0。原回声脚本按费用等值核对的 `accountingMatches=false / unverified` 保留为当时结果。依照既有模型模块的兜底契约，$0.00123905 可验为完整 token 对应的保守预算上界，覆盖已独立确认的 $0.00062167 列表费用；它不是实收。当前代码的预算 `costUsd` 来自版本化价表重算，原 Gateway 报价仅审计，供应商实收另列且不二次加账。新回归复用上述数值，未重复模型请求，未放行角色产物。

### 6. 取消超时与回归单测
连接等待已纳入每次请求的 signal/timeout，取消后晚到连接零 RPC，并移除冗余无 signal 连接。Gateway 与价格定向 30 项通过，当前工作树完整 430 项通过。新增回归覆盖缓存写入、保守上界、版本/hash 留存、未知/覆盖路由、历史付费会话拒绝及重启后的缺失/变更计量基线零重派。

## 二、门禁结论

### 已通过（仅限已验边界）
- **运行时与本体守卫**：官方独立 Node 24.22.3 启用 `fs-safe` ACL；`agentRuntime.id === openclaw` 及禁 `native` 守卫实测拦截 `implicit` 配置。
- **零模型控制面**：显式 `openclaw` 政策下，真实双会话通过权限、key、配置、entry、idle abort、runtime/宿主/工具 guard、幂等重放/采用与 `fresh` 零费用读取。
- **独立镜像与 SDK 沙箱**：`crewos-pr13` 成功构建固定 `imageID`；官方公开 SDK `offline` 验证双容器四工具读写、跨会话/宿主/symlink 越界阻断、容器约束与 `ENETUNREACH 101` 无网探测，并经 Gateway `sessions.files.get` 一致回收文件。
- **独立真实回声连通**：零工具配置下，单次供应商请求完成 `agent → wait → GATEWAY_OK`；不代表角色产物或计费通过。
- **预算计量上界**：四类 token 与独立供应商 JSON 一致；同一版本模型价表保守估价、事件来源和重启快照通过离线回归。供应商实收与预算占用分列，不要求金额相等。
- **代码回归**：Gateway 与价格定向 30 项、当前工作树全量 430 项通过。

### 边界限制与不通过项
- **测试边界**：上述 SDK 沙箱证据不能替代模型驱动的角色工具与飞书验收；单次真实远端回声另列，不宣称生产级 rootless 隔离。
- **未明与警告项**：symlink 越界读仅为泛化失败，未解析具体拒绝原因；SDK 自动 `prune` 存在警告，自动清理未通过；旧 `implicit` 配置仅含宿主政策的预检不作全 guard 通过。

### 未放行（不得声称通过）
- **实收与真实角色执行**：单次回声的供应商费用已独立确认，预算保守估价可以使用；缓存时效仍未知，运行时的估价不宣称为实收。当前版本尚未重跑真实模型角色工具循环与其生产核账链。
- **动态控制与端到端**：真实活动请求急停、进程重启续跑、飞书—Gateway 五角色全链未验收；生产正式 `publish` 保持 `disabled`。

> 收尾时所有任务容器已按固定镜像与私有挂载复核后回收，独立 `crewos-pr13` VM 已停止；原默认 profile 仍运行且全局 context 未变。身份、token、状态库及完整回执仅留私有目录，不提交。
