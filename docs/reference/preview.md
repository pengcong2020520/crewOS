# 独立预览部署

预览服务使用独立的 `:4871` 网关，查看已完成且经过最终人工批准的项目产物。按现行契约，负责人在飞书点击终审关口批准后，网关在 30 分钟窗口内对每次批准自动尝试一次 `launch`，业务服务把预览地址或失败错误码回帖到原项目话题；运维仍可手动 `launch`。指挥台没有启动按钮。当前本机 Linux 常驻项目已实测终审自动租约、原话题 URL、W-07 同租约交互和负责人停止后的 HTTP `404` 与资源释放；本轮网关重建后接回原容器，不等于 daemon 故障或自然到期验收，见[现场记录](../archive/acceptance/2026-12-03-preview-studio-live.md)。

## 准备专用 daemon

在 Linux 主机为预览准备**独立 OS 账户和独立 rootless Docker daemon**。该账户只获准访问预览所需的运行目录，不应能读取飞书或模型密钥；daemon 只承载预览网关、socket proxy 和预览容器。业务服务及其沙箱继续使用原运行方式。按 [Docker 官方 rootless 指南](https://docs.docker.com/engine/security/rootless/)安装后，在该 daemon 的配置中设置标签 `crewos.preview.dedicated=true`，取得它自己的 Unix socket 路径。不能填 `/var/run/docker.sock` 或当前业务 Docker 的 socket。部署入口会调用该 socket 的 `docker info` 并同时要求 `SecurityOptions` 含 `name=rootless`、`Labels` 含该专用标签，否则拒绝启动。标签只是部署声明，不能代替实际账户、文件权限和 daemon 隔离。`docker-socket-proxy` 开启了容器、网络、卷及写操作，**它并不提供逐容器授权**；专用 daemon 是必要边界。

预览网关必须读取与常驻 CrewOS 服务同一套 `data/` 与 `workspace/`。`CREWOS_RUNTIME_ROOT` 指向包含这两个目录的绝对路径；其 `data/crewos.sqlite` 是已有项目库。网关容器内的库路径固定为该文件，业务服务因此不能用 `CREWOS_DB_PATH` 改成其他文件名，否则网关会新建一个空库，既看不到飞书批准也不会回帖，且不报错；部署后可用 `npm run preview:compose -- sweep` 并核对网关读到的事件数。运行部署命令的 UID/GID 需要对 `data/` 有读写权限、对 `workspace/` 有读取权限。不要复制正在运行的 SQLite 文件作为部署方法。

预览部署环境的 `CREWOS_CONSOLE_PORT` 必须与业务指挥台的实际端口相同；未设置时两边默认 4870。例如业务指挥台使用 4872 时，也须在预览部署环境显式设置 4872，再重建网关，才能在 W-07 嵌入预览。端口只接受十进制整数 1024～65535，无效值在部署入口或网关启动时拒绝；CSP 的 `frame-ancestors` 只包含这个端口的两个回环主机名，不从浏览器请求推断。

## 启动与查看

以下命令只能在 **Linux daemon 所在主机或同一 Linux VM** 的仓库根目录执行。macOS 上 Lima 转发到 `~/.lima/.../docker.sock` 的路径只供宿主 CLI 连接，Docker daemon 无法把它作为容器 bind source；`preview:compose` 在 macOS 会先报 `PREVIEW_COMPOSE_LINUX_HOST_REQUIRED`。路径示例应替换为该 Linux 环境中的专用 socket 与运行目录：

```bash
export CREWOS_PREVIEW_ROOTLESS_SOCKET="/run/user/$(id -u)/docker.sock"
export CREWOS_RUNTIME_ROOT=/srv/crewos
export CREWOS_PREVIEW_DOCKER_BIN=/usr/bin/docker
npm run preview:compose -- up
npm run preview:compose -- ps
curl -f http://127.0.0.1:4871/healthz
```

部署入口先检查 socket 与 rootless 状态，拉取固定 digest 的 Node 镜像，然后在**同一个专用 daemon**上构建并启动 Compose。网关只向宿主回环地址发布 `4871`；socket proxy 不发布宿主端口。预览容器没有宿主端口，只连接自己的内部网络；网关临时接入该网络。网关镜像包含已锁定的 Docker CLI；容器内不挂 Docker socket。

### macOS 上的 Lima 隔离烟测

Lima 自带 `template:docker`，其 daemon 在 Linux 客户机内以 rootless 模式运行，但模板默认挂载整个用户主目录。下面的 `--mount-only` 覆盖默认挂载：只提供来自已提交代码的干净构建目录，以及**全新、无业务数据**的测试 `data/workspace`。不要把主线 `.env.local`、生产 SQLite 或整个 HOME 挂进 VM。在 macOS 终端准备目录并创建 VM（将源码路径改成 PR 分支的真实路径）：

```bash
export CREWOS_PREVIEW_SOURCE_TREE=/absolute/path/to/crewOS-pr16
export CREWOS_PREVIEW_SOURCE_DIR="$(mktemp -d /private/tmp/crewos-preview-source.XXXXXX)"
export CREWOS_PREVIEW_RUNTIME_DIR="$(mktemp -d /private/tmp/crewos-preview-runtime.XXXXXX)"
mkdir -p "$CREWOS_PREVIEW_RUNTIME_DIR/data" "$CREWOS_PREVIEW_RUNTIME_DIR/workspace"
git -C "$CREWOS_PREVIEW_SOURCE_TREE" archive HEAD | tar -x -C "$CREWOS_PREVIEW_SOURCE_DIR"
limactl create --name crewos-preview --cpus 4 --memory 4 --disk 30 \
  --mount-only "$CREWOS_PREVIEW_SOURCE_DIR" \
  --mount-only "$CREWOS_PREVIEW_RUNTIME_DIR/data:w" \
  --mount-only "$CREWOS_PREVIEW_RUNTIME_DIR/workspace" template:docker
limactl start crewos-preview
```

在 VM 内安装 Node.js 24，保留模板已有的 rootless Docker 配置，并给该 daemon 的 `~/.config/docker/daemon.json` 增加 `"labels": ["crewos.preview.dedicated=true"]` 后重启其 user service。以下命令由 **Mac 终端**传入刚生成的目录变量，但实际在 **VM 内**执行；`CREWOS_PREVIEW_ROOTLESS_SOCKET` 是客机自身的 socket，不能填 macOS 转发路径：

```bash
limactl shell crewos-preview env \
  CREWOS_PREVIEW_SOURCE_DIR="$CREWOS_PREVIEW_SOURCE_DIR" \
  CREWOS_PREVIEW_RUNTIME_DIR="$CREWOS_PREVIEW_RUNTIME_DIR" bash -lc '
  guest_source="$(mktemp -d /tmp/crewos-preview-build.XXXXXX)"
  cp -a "$CREWOS_PREVIEW_SOURCE_DIR/." "$guest_source/"
  cd "$guest_source"
  export CREWOS_RUNTIME_ROOT="$CREWOS_PREVIEW_RUNTIME_DIR"
  export CREWOS_PREVIEW_ROOTLESS_SOCKET="/run/user/$(id -u)/docker.sock"
  export CREWOS_PREVIEW_DOCKER_BIN=/usr/bin/docker
  test ! -e "$CREWOS_RUNTIME_ROOT/.env.local"
  npm ci && npm run build
  npm run preview:compose -- config
  npm run preview:compose -- up
  curl -f http://127.0.0.1:4871/healthz
'
```

以上早期烟测仅验证专用 rootless daemon 的 Compose 启动和无业务数据的健康检查；当时共享目录上的 SQLite WAL 锁语义未作为生产拓扑验证。此后本机常驻已迁到 Linux 原生 ext4 与独立 UID/daemon，见[运行说明](resident-linux-runtime.md)；该迁移仍不代替当前项目真实租约和浏览器验收。

## 创建与回收预览

在项目状态为 `done`、最终发布关口有批准事件、团队包与锁定哈希一致、当前发布源码与该批准前的独立审计回执一致，且已生成 `app/server.mjs` 与 `app/public/index.html` 时执行：

```bash
npm run preview:compose -- launch <project-uuid>
```

命令返回 `http://<租约ID>.localhost:4871/` 格式的预览 URL 和到期时间。使用前须确认本机浏览器将 `*.localhost` 解析到回环地址；每个租约有独立浏览器源，支持应用的同源请求与绝对路径。随机租约 ID 仅用于临时预览；默认有效 30 分钟。检查完成可立即执行 `npm run preview:compose -- release <lease-uuid>`。服务每 60 秒扫描过期、停止和失败租约；网关在项目停止或租约过期时立即拒绝新请求。`npm run preview:compose -- sweep` 可手动触发回收；`npm run preview:compose -- down` 关闭网关与代理。

旧版无版本号的源码审计哈希不能用于预览。已有项目若因此收到 `PREVIEW_APPROVED_AUDIT_MISSING`，须用当前版本重新独立审计源码，并由负责人重新批准最终关口；不可直接改写历史回执。

网关只接受约束后的 GET/HEAD/POST：真正零字节且没有 `Content-Type` 的 POST 可用于无正文动作；只要有正文就必须声明受支持的类型，声明不支持的类型即使正文为空也会拒绝。实际接收字节而非 `Content-Length`/`Transfer-Encoding` 决定是否为空，1 MiB 上限与来源检查仍生效。网关给所有响应设置 CSP sandbox、不转发请求 Cookie 和上游 `Set-Cookie`、不开放 CORS、限制文件类型与体积。模型产物运行于固定 Node 镜像、非 root、只读根文件系统、去权限和限资源容器中。加载器在无网络容器中把已校验产物放入租约专用具名卷，预览容器只读挂载。

## 当前验收边界

本地 Colima 是共享 daemon，部署脚本会拒绝它。隔离 Lima 客机的 rootless Compose 启动、健康检查及代理部分禁用端点已实测。可在安装 Chrome 的 macOS 开发机运行 `npm run build && node scripts/preview-browser-acceptance.mjs`，用合成数据库检查实际指挥台的 iframe、CSP 和租约浏览器存储隔离；脚本不连接飞书或 Docker。早期隔离 Lima 项目曾在专用 rootless daemon 上完成终审自动预览、原话题回帖、真实容器的浏览器使用与 W-07、租约回收、重启及备份恢复，见 [PR16 飞书真实验收](../implementation/preview-feishu-live-acceptance-2026-12-01.md)。当前常驻改为 Linux 原生文件系统与双 UID/daemon；正式团队项目的终审、自动健康租约、原话题 URL、同租约 W-07 与外部页面交互、负责人停止后 HTTP `404` 及容器/卷/网络清理均已实测。此处重建的是网关，原租约到期、应用容器、网络和卷不变；不推断 daemon 故障、30 分钟自然到期或整机重启也已通过。独立物理 Linux 主机与跨主机备份恢复未覆盖；数据库换主机或换运行根后的旧快照绝对路径也未验收，现场见[本轮记录](../archive/acceptance/2026-12-03-preview-studio-live.md)。
