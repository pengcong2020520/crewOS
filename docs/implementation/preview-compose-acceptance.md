# PR13 · 独立预览与 Compose 验收记录（2026-11-30）

## 已实现的链路

`preview_leases` 记录随机租约、项目、制品哈希和到期时间；只有项目已完成、最终人工关口已批准、团队包仍与项目锁定哈希一致时才能启动。网关 `:4871` 从请求的 `<租约ID>.localhost` Host 与数据库实时确认租约和项目状态，使用固定容器 DNS 访问该租约的预览容器，拒绝过期、停止、错误 Host、路径穿越、跳转和超限内容，不转发 Cookie 或上游 `Set-Cookie`，也不开放 CORS。每个租约独占浏览器源，应用的同源请求与绝对路径可用。指挥台 W-07 只读展示有效租约的 iframe；无租约时显示未启动。

Docker 控制器只接受服务端固定的 Node 镜像与参数。它把受限产物经无网络加载器写入每租约具名卷，核对 SHA256，再启动非 root、只读、去权限、限 CPU/内存/PID 的预览容器。每个租约有独立内部网络，只连接该容器和网关。过期、停止、失败与启动扫描清理容器、卷、网络。Compose 仅部署预览网关和 socket proxy，不替代现有飞书服务或 Node 测试沙箱。

`npm run preview:compose` 要求显式 Unix socket，拒绝 `/var/run/docker.sock`，并从同一个 socket 验证 daemon 的 `name=rootless` 与 `crewos.preview.dedicated=true` 标签后运行 Compose。socket proxy 的 `POST=1`、`CONTAINERS=1` 等权限很宽；专用 daemon 是实际安全边界，标签只是配置声明。

## 已取得的证据

| 验证 | 结果 | 证据范围 |
| --- | --- | --- |
| `npm test` | 138/138 通过 | 包括网关租约/Host/Header/路径/跳转、关口、rootless/专用标签拒绝、固定容器参数、项目停止清理、W-07 API 与既有回归。 |
| `docker compose -f deploy/preview.compose.yaml config -q` | 通过 | Compose 语法和必填变量可解析；不等于服务启动。 |
| `docker build -f deploy/preview.Dockerfile -t crewos-preview-gateway:pr13 .` | 通过 | 本机 Colima `linux/arm64` 构建成功；镜像中 Docker CLI `29.5.2` 可运行。镜像未发布。 |
| 本机 Colima socket 执行 `npm run preview:compose -- config` | 按预期失败，`PREVIEW_ROOTLESS_DAEMON_REQUIRED` | 同时验证入口不会退回共享 daemon；没有启动 Compose 服务。 |
| 临时 Docker 网络试验 | 网关模拟容器可访问两个独立内部网络中的预览容器；A 容器连接 B 的 IP 失败、访问公网失败，预览容器无宿主端口 | 使用本机 Colima 共享 daemon，只验证 Docker 网络隔离语义；创建的临时容器和网络已删除。 |
| 临时只读卷试验 | 对等容器可读取预览 HTTP；预览容器 UID 65534、写入只读卷失败 `EROFS`、读取虚构宿主敏感路径失败 `ENOENT` | 使用本机 Colima 共享 daemon，只验证具名卷和容器权限语义；临时资源已删除。 |

## 尚未通过的发布门禁

本机没有**独立 OS 账户下的专用 rootless daemon**，因此没有在目标拓扑上完成 Compose 正向启动、代理 API 越权请求负向测试、主业务密钥目录不可达验证、真实项目完整启动与超时清理、跨租约并发、浏览器 W-07/iframe/CSP 视觉检查、故障重启和数据库备份恢复。`launch` 目前是显式 CLI 操作，尚未由飞书最终批准回执或指挥台自动触发。此 PR 保持 Draft；上述缺口完成前不得把预览或“生产安全编排”标为真实验收通过。

## PR16 本机 rootless 前置修复

本机 Lima `template:docker` 可提供 Linux 客机内的 rootless daemon，但 macOS 转发 socket 的宿主路径不是 daemon 可挂载的客机路径。预览入口现只允许在 Linux 客机或 Linux daemon 主机执行，确保 CLI `--host` 与 socket proxy 的 bind source 使用同一客机 socket；macOS 在任何 Docker 调用前拒绝。回归用真实临时 Unix socket 与假 Docker CLI 验证拒绝顺序和路径一致性。`npm test` 为 190/190 通过；用示例变量执行的 `docker compose -f deploy/preview.compose.yaml config -q` 通过。Lima 示例显式覆盖默认 HOME 挂载，只传干净代码和空的 `data/workspace`；本次没有创建 VM 或启动预览服务，因此上述发布门禁仍未通过。

部署说明见[独立预览部署](../reference/preview.md)，设计约束见[PR13 计划](preview-compose-plan.md)。
