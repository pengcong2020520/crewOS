# PR13 · 独立预览与 Compose 验收记录（2026-11-30）

## 已实现的链路

`preview_leases` 记录随机租约、项目、制品哈希和到期时间；只有项目已完成、最终人工关口已批准、团队包仍与项目锁定哈希一致时才能启动。网关 `:4871` 从请求的 `<租约ID>.localhost` Host 与数据库实时确认租约和项目状态，使用固定容器 DNS 访问该租约的预览容器，拒绝过期、停止、错误 Host、路径穿越、跳转和超限内容，不转发 Cookie 或上游 `Set-Cookie`，也不开放 CORS。每个租约独占浏览器源，应用的同源请求与绝对路径可用。指挥台 W-07 只读展示有效租约的 iframe；无租约时显示未启动。

Docker 控制器只接受服务端固定的 Node 镜像与参数。它把受限产物经无网络加载器写入每租约具名卷，核对 SHA256，再启动非 root、只读、去权限、限 CPU/内存/PID 的预览容器。每个租约有独立内部网络，只连接该容器和网关。过期、停止、失败与启动扫描清理容器、卷、网络。Compose 仅部署预览网关和 socket proxy，不替代现有飞书服务或 Node 测试沙箱。

`npm run preview:compose` 要求显式 Unix socket，拒绝 `/var/run/docker.sock`，并从同一个 socket 验证 daemon 的 `name=rootless` 与 `crewos.preview.dedicated=true` 标签后运行 Compose。socket proxy 的 `POST=1`、`CONTAINERS=1` 等权限很宽；专用 daemon 是实际安全边界，标签只是配置声明。

## 已取得的证据

| 验证 | 结果 | 证据范围 |
| --- | --- | --- |
| `npm test` | 191/191 通过 | 包括网关租约/Host/Header/路径/跳转、关口与审计源码绑定、rootless/专用标签拒绝、固定容器参数、项目停止清理、SQLite 备份恢复故障注入、W-07 API 与既有回归。 |
| `docker compose -f deploy/preview.compose.yaml config -q` | 通过 | Compose 语法和必填变量可解析；不等于服务启动。 |
| `docker build -f deploy/preview.Dockerfile -t crewos-preview-gateway:pr13 .` | 通过 | 本机 Colima `linux/arm64` 构建成功；镜像中 Docker CLI `29.5.2` 可运行。镜像未发布。 |
| 本机 Colima socket 执行 `npm run preview:compose -- config` | 按预期失败，`PREVIEW_ROOTLESS_DAEMON_REQUIRED` | 同时验证入口不会退回共享 daemon；没有启动 Compose 服务。 |
| 临时 Docker 网络试验 | 网关模拟容器可访问两个独立内部网络中的预览容器；A 容器连接 B 的 IP 失败、访问公网失败，预览容器无宿主端口 | 使用本机 Colima 共享 daemon，只验证 Docker 网络隔离语义；创建的临时容器和网络已删除。 |
| 临时只读卷试验 | 对等容器可读取预览 HTTP；预览容器 UID 65534、写入只读卷失败 `EROFS`、读取虚构宿主敏感路径失败 `ENOENT` | 使用本机 Colima 共享 daemon，只验证具名卷和容器权限语义；临时资源已删除。 |

## 尚未通过的发布门禁

本机没有**独立生产 OS 账户下的专用 rootless daemon**；真实项目完整启动与超时清理、跨租约容器并发、真实容器中的浏览器 W-07、故障重启和数据库备份恢复尚未通过。`launch` 目前是显式 CLI 操作，尚未由飞书最终批准回执或指挥台自动触发。此 PR 保持 Draft；上述缺口完成前不得把预览或“生产安全编排”标为真实验收通过。

> 更新（2026-12-01）：上述真实项目启动与回收、跨租约隔离、真实容器浏览器 W-07、故障重启、备份恢复与飞书终审自动触发，已在 PR16 的独立账户 rootless 客机中实测通过，见 [PR16 飞书真实验收](preview-feishu-live-acceptance-2026-12-01.md)。独立物理主机与跨主机恢复仍未覆盖。

## PR16 本机 rootless 前置修复

本机 Lima `template:docker` 可提供 Linux 客机内的 rootless daemon，但 macOS 转发 socket 的宿主路径不是 daemon 可挂载的客机路径。预览入口现只允许在 Linux 客机或 Linux daemon 主机执行，确保 CLI `--host` 与 socket proxy 的 bind source 使用同一客机 socket；macOS 在任何 Docker 调用前拒绝。回归用真实临时 Unix socket 与假 Docker CLI 验证拒绝顺序和路径一致性。前置修复提交时 `npm test` 为 190/190 通过；用示例变量执行的 `docker compose -f deploy/preview.compose.yaml config -q` 通过。Lima 示例显式覆盖默认 HOME 挂载，只传干净代码和空的 `data/workspace`；后续真实烟测记录如下。

### 隔离 Lima rootless Compose 烟测

在单独的 `crewos-preview-smoke` Lima 客机中，从 PR16 已提交代码的 `git archive` 建立只读源码挂载，只附加全新空 `data/workspace`；`findmnt` 仅显示这三处与本任务相关的挂载，未挂主机 HOME、主项目 `.env.local` 或生产 SQLite。客机 Docker `SecurityOptions` 含 `name=rootless`，daemon 标签含 `crewos.preview.dedicated=true`，Socket 路径为客机内 `/run/user/501/docker.sock`。客机无预装 Node；从项目锁定 digest 的 Node 镜像提取 `v24.22.3` 二进制运行原 `scripts/preview-compose.mjs`，镜像构建仍由原 Dockerfile 完成。

原入口脚本的 `config` 与 `up` 均成功，两个 Compose 服务启动；客机和 Mac 宿主的 `http://127.0.0.1:4871/healthz` 均返回 200，网关健康状态为 `healthy`。网关为 UID/GID `501:1000`、只读根文件系统，只挂空的运行目录；socket proxy 无宿主发布端口、Socket 只读挂载。网关经代理读取 `/info` 得到上述 rootless 状态与专用标签；读取 `/containers/json` 仅得到该 daemon 中的 2 个 Compose 容器；`GET /secrets` 与 `GET /build` 均返回 403。网关内不存在主项目凭据路径。对未知租约 Host 的宿主请求返回 404，响应含 CSP sandbox 与 `nosniff`。测试结束已执行 Compose `down`，并停止、删除临时 VM 与目录。

这证明隔离 VM 的入口脚本、镜像构建、Compose、健康探针及部分代理禁用端点可运行；不证明独立生产账户、其他代理 API 无越权、真实项目租约、跨 VM SQLite WAL 或备份恢复。以上门禁仍保持未通过。代码复核另发现预览原先只检查历史批准事件，未核对当前源码。现已在启动前将全部发布源码与该关口之前的同项目审计回执 `sourceHash` 比对；回归确认实际 `WorkflowRunner.submitGate` 批准后更改源码、或数据库夹具中更改服务源码和测试文件，均会拒绝启动，未修改的批准产物仍可启动。此项是离线回归，不替代真实项目预览验收。

### 第二次隔离客机准备（未完成真实租约）

为验证剩余租约门禁，新建独立 `crewos-preview-pr16` Lima 客机：从 PR16 HEAD 的 `git archive` 复制干净源码，只挂该源码及全新空 `data/workspace`；客机 `findmnt -t virtiofs` 仅列出这三项任务挂载。没有挂主项目 `.env.local`、数据库或 HOME。`scripts/preview-live-fixture.mjs` 已在宿主的独立 `/tmp/crewos-preview-live-host-smoke-20261130` 生成两项合成 `done` 项目，均具有当前团队包哈希、v2 源码审计哈希和其后的终审批准事件；它只准备测试数据，不证明预览容器能启动。

这次客机的 `template:docker` 首次引导在 `get.docker.com` 脚本的 Ubuntu `apt-get -qq update` 下载索引阶段耗时超过 `limactl start` 等待上限，命令返回失败；检查时客机仍为 `Running`，`docker` 命令尚不存在，未执行 Compose、`launch`、浏览器预览、双租约、超时回收或备份恢复。该客机随后停止并删除。后续接手者可按[独立预览部署](../reference/preview.md)重建无凭据客机，等待 Docker 完整安装，再把仓库源码复制到客机原生文件系统、`npm ci && npm run build`，以 `node scripts/preview-live-fixture.mjs /tmp/crewos-preview-live-<标记>` 建立两项目夹具；仅在专用 rootless daemon 与标签检查通过后运行 `preview:compose up/launch`。本记录不能作为真实租约验收通过证据。

后续独立复查发现旧式源码集合哈希没有文件边界编码。现已统一使用带版本号、数量和逐文件长度的 `v2:<sha256>`，旧审计回执不能用于批准或预览。回归构造了两组不同文件但旧摘要相同的产物，确认新版摘要不同且审批后替换被拒；`npm test` 为 190/190 通过。历史项目需重新审计并由负责人重新批准。此项仍属于离线门禁，不改变上述真实环境缺口。

### W-07 合成浏览器验收

在本分支执行 `npm run build && node scripts/preview-browser-acceptance.mjs`。脚本只创建全新临时 SQLite、两个合成项目/租约和本地 HTTP 上游；用独立用户资料的 Google Chrome 158.0.8127.88 打开实际 `:4870` 指挥台并选中项目，不连接飞书或 Docker。退出时关闭临时服务并删除数据库、浏览器资料；截图另存于 Git 忽略的 `data/preview-browser-acceptance/`，下图是本次现场截图。

![实际指挥台中的 W-07 合成隔离预览](assets/w07-synthetic-browser-2026-11-30.png)

浏览器收到独立的 `<租约 UUID>.localhost:4871` iframe；合成预览脚本确实运行，父页不能读取子页 DOM，子页不能读取父页 DOM。CSP 把 `https://example.com/` 连接记为违规，网关未向浏览器传递上游 `Set-Cookie`。随后在同一浏览器资料中分别访问两个租约源，第二个源读不到第一个源写入的 `localStorage`。这些是**合成浏览器夹具**的实测结果；网关上游被替换为本地服务器，因此不能代替真实 Docker 容器、生产账户、项目源码批准链、故障重启或数据库备份恢复验收。

### SQLite 备份恢复故障注入

新增回归先在全新 SQLite 里建立有效租约，用 `VACUUM INTO` 制作备份，再从备份重开数据库并模拟专用 daemon 的容器已消失。原实现会释放这条租约、让网关返回 404，却把 `sweep` 清理数报为 0；现已修正为 1，并核对只产生一条释放事件。完整 `npm test` 为 191/191 通过。此测试使用缺失容器的 Docker 替身，只覆盖数据库状态机和运维计数；生产 daemon 的容器、卷、网络清理以及跨主机备份恢复仍待现场验收。

部署说明见[独立预览部署](../reference/preview.md)，设计约束见[PR13 计划](preview-compose-plan.md)。
