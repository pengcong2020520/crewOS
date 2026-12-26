# 02-graceful-lifecycle · 优雅启停

状态：部分。停收、在途任务排空、25 秒超时、租约释放与刷盘顺序已测；历史 macOS LaunchAgent 验收后，当前本机 Linux 常驻两个 Bot 的初始化失败退出、systemd 故障重启及受控 VM 冷启自启已实测。整机重启和活动预览租约中的故障恢复未验。

## 候选包和标签包的启动前检查

两条发布流水线都用 `node scripts/package-service.mjs <归档路径>` 生成和检查服务包。执行前需要完成构建。打包时明确列入 `config/models.json` 和 `config/bifrost-pricing.json`，两者都是生成网关配置的输入。标签发布仍须核对主分支、版本号与校验和。

服务包只接受列入清单的普通文件。打包前跳过 Mermaid 的独立安装目录，拒绝符号链接、其他依赖目录、工作区、本地凭据、数据库及其旁文件和本机导出的团队包。只随包分发根目录的 `.env.local.example` 模板。即使某份文件被 Git 忽略，也要单独检查。校验临时归档的必需输入后才替换目标，失败时删除临时归档、保留原文件。可用 `node --test scripts/package-service.test.mjs` 在合成目录验证。

可把归档解到独立空目录，安装锁定依赖后运行 `node --input-type=module -e "import { expectedGatewayFiles } from './scripts/gateway-config.mjs'; console.log(Object.keys(await expectedGatewayFiles(process.cwd(), {})))"`。应生成三份配置的文件名，过程无需密钥或网络模型请求。

## Spec

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L5，里程碑 M1，目标源码 `ops/graceful-lifecycle.ts`。
- **责任与外部契约**：SIGTERM/SIGINT 后停止接新事件；25 秒内等待在途原子步；刷 WAL、释放容器租约并记录未完成任务。
- **依赖边界**：仅依赖协议层和已验收的上游模块；与飞书、模型、Docker 等外部系统的交互必须通过显式适配器。

## Plan / Tasks

1. 固定输入输出类型、失败语义和持久化字段，并补对应测试夹具。
2. 定义 shutdown 状态机与统一资源注册表；测试超时路径。
3. 更新本页实测命令、环境和证据，再运行完整 `npm test` 回归。

历史 macOS 常驻增量：LaunchAgent 使用 Node 24 的绝对路径、仓库工作目录、忽略的本地凭据及 SQLite 文件；提供安装、启动、停止、状态命令，退出时停止入站、排空在途步骤后关闭数据库。当前单份数据库运行在 Linux 客机原生文件系统；业务和管理员进程由 systemd 管理，Mac 旧消费者已停用，避免同一飞书应用出现两个长连接。运行与回滚见[本机 Linux 常驻说明](../reference/resident-linux-runtime.md)。

PR04 接线约定：服务入口仅注册一次 SIGINT/SIGTERM；先拒绝新入站，随后等待已登记的项目任务在 25 秒内完成，最后停止定时维护并关闭 SQLite。若超时仍有任务，不能把数据库当作已安全排空；留下可恢复书签与明确日志，进程退出由 LaunchAgent 重启。每个清理动作幂等，第二次信号不并发关闭同一数据库。

常驻入口的**初始化失败**与运行中 SIGTERM 分开处理：在飞书连接或控制台监听完成前，如果团队包、沙箱预检、配置或恢复步骤失败，关闭已经打开的 SQLite，记录不含凭据的错误码，并明确以非零状态结束进程。不能只设置 `process.exitCode`，因为 SDK 定时器或其他仍引用的句柄会让失败进程继续占着 LaunchAgent 的 PID，`KeepAlive.SuccessfulExit=false` 便无法重启。业务与管理员入口都遵守此约定；正常 SIGTERM 继续走既有停收、排空与刷盘流程，沙箱硬失败门禁不放宽。离线 harness 使用实际编译入口的子进程和预加载的引用定时器制造启动失败，验非零退出、错误码与无超时；真实 LaunchAgent 重启及 Docker 瞬时超时另在常驻环境验收。

## 入口失败时的启动顺序

配置不合法或工作区探针失败时，服务应直接返回对应的诊断。仅在启用了 Pi 时加载完整会话 SDK。业务入口在工作区探针通过后、恢复发布和接入飞书前加载，管理入口在校验配置与运行时后、创建通道前加载。缺少 SDK 或其关键导出时仍停止启动。测试用例保留五秒的进程退出期限。

## Harness 验收

注入长任务后发 SIGTERM：无新项目进入；已提交步不丢；超时后状态可重启恢复；WAL 可 checkpoint。

PR04 另验：真实服务入口用 `GracefulLifecycle` 管理连接与任务，而不是另写独立信号函数；维护计时器在退出时取消；退出流程只在活跃任务排空后关闭数据库。

当前 harness：`test/graceful-lifecycle.test.ts` 覆盖停收、超时与排空中产生的后续任务；`test/dynamic-feishu-pack-routing.test.ts` 以假 SDK 通道验证停收后拒绝新根消息、旧工作流完成后才关闭传输；`test/service-work-gate.test.ts` 验证维护与活跃任务互斥。早期 77 项回归和[真实飞书记录](../implementation/service-guard-pack-routing-acceptance.md)证明过当时的候选重启与预算命令回执；当前 Linux 常驻的故障退出、自动重启和受控 VM 冷启另见[运行说明](../reference/resident-linux-runtime.md)。这些证据不等于整机重启或在途节点续跑验收。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。
