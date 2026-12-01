# PR13 主线整合与当前验收

从 origin/main 的交接提交 0a1f35b 创建独立工作树，将 PR13 的 8a444ec 整合到当前主线。原主目录保留此前 PR17 分支的未完成合并，本次开发仅在独立工作树进行。

## 已核对状态

GitHub PR17、PR16 已合并且原分支检查通过，PR13 仍为 Draft。最新交接记录的常驻服务在另一台主机。这台电脑没有对应主目录、私有运行库或 LaunchAgent。通过已登录飞书客户端核对隔离群，能看到交接中的造队发布、热修待发布、文档交付及 P-0003 预览回执。另一台主机实时库计数仍待其本地只读核对。

## 整合变更

- PackRuntimeRegistry 保留 CrewForge 的 HostEnvironment 参数和正式包激活检查，新增第五参数供候选运行时单群限制。
- SQLite 同时保留管理员、造队、预览表，并增加运行时会话账本。
- 保留主线可信关口、终审打回、产物版本、文档 outbox、跨进程 SSE 与预览回帖。
- Pi 独立审计改用主线 v2 带边界源码哈希，拒绝旧格式和当前源码不一致的回执。
- Pi 与 Messages 复用同一关口上下文，包括五角色 releaseEvidence 终审。已提交批准和打回元数据进入系统层，自由修改意见保留在任务层，审计自动返工期间意见持续有效。
- 五角色包保留 0.2.3 的 Node.js、HOST、PORT 和 CREWOS_DATA_DIR 约定，合并审计反例返工要求后升为 0.2.4。该版本尚未完成真实模型全链验收。

## 本地证据

完整 npm test 340/340，npm run check 与 git diff --check 通过。新增回归覆盖 Pi 缺失关口零模型拒绝、共享打回意见持续与失效、旧或错配审计哈希拒绝。既有组合回归覆盖管理员正式包激活、预算重启、产物发布与预览。

固定 SDK 的无凭据 ACP 协议夹具通过 macOS deny-default 沙箱 initialize，宿主、派生进程、符号链接与回环网络探针拒绝。真实固定 Codex ACP 仍在 initialize 失败，代码 ACP_OFFLINE_PREFLIGHT_FAILED，模型请求为零。

本机 Docker Desktop 29.7.2 可用。下载锁定 Node 镜像后，pi-docker-diagnostic-check.mjs 真实无网容器通过挂载、相对 import 与脱敏检查，模型调用为零。

## 飞书候选现状

用户已确认暂停另一台主机的常驻业务 Bot。候选使用独立工作树、单一 CrewOS 管家隔离联调群、新数据库 data/pr13-pi-live.sqlite 和本地私有 Pi 包，五角色均为 Pi，模型 gpt-6-luna。凭据在进程内读取既有归档，仅写 Git 忽略且权限 0600 的配置。

Agent 通过飞书客户端发送两条合成五角色需求，包括一条结构化提及业务 Bot。只读 API 核对提及属于当前应用，后台 im.message.receive_v1 事件日志显示 SUCCESS，耗时 71–72 毫秒，订阅与权限已发布。候选服务报告连接建立，TCP 长连接存在，但无入站事件帧，独立库项目数和事件数均为零。追加 /help、/status 诊断最初也未进入候选。随后新的 /help 通过真实 WebSocket 帧、SDK、单群准入和装包进入命令处理，飞书原话题收到完整帮助回帖。已再次通过飞书发起五角色需求，节点验收继续中。之前未接收的事件尚未确认根因。

## 剩余门禁

Pi 五角色真实飞书节点、两道人审、独立 Docker 审计、文档原位修订与最终完成仍待本候选验收。真实 OpenClaw Gateway、固定 Codex ACP 登录与受控出站尚未验收，PR13 保持 Draft。当前结果不构成常驻服务升级或生产部署证据。
