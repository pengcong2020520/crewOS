# 独立预览部署

当前预览服务是独立的 `:4871` 网关，用于查看已完成且经过最终人工批准的 `mvp-fullstack-crew` 项目产物。启动预览需显式执行 `launch`；当前没有指挥台按钮或飞书消息自动启动预览。此功能仍处于 Draft 验收阶段。

## 准备专用 daemon

在 Linux 主机为预览准备**独立 OS 账户和独立 rootless Docker daemon**。该账户只获准访问预览所需的运行目录，不应能读取飞书或模型密钥；daemon 只承载预览网关、socket proxy 和预览容器。业务服务及其沙箱继续使用原运行方式。按 [Docker 官方 rootless 指南](https://docs.docker.com/engine/security/rootless/)安装后，在该 daemon 的配置中设置标签 `crewos.preview.dedicated=true`，取得它自己的 Unix socket 路径。不能填 `/var/run/docker.sock` 或当前业务 Docker 的 socket。部署入口会调用该 socket 的 `docker info` 并同时要求 `SecurityOptions` 含 `name=rootless`、`Labels` 含该专用标签，否则拒绝启动。标签只是部署声明，不能代替实际账户、文件权限和 daemon 隔离。`docker-socket-proxy` 开启了容器、网络、卷及写操作，**它并不提供逐容器授权**；专用 daemon 是必要边界。

预览网关必须读取与常驻 CrewOS 服务同一套 `data/` 与 `workspace/`。`CREWOS_RUNTIME_ROOT` 指向包含这两个目录的绝对路径；其 `data/crewos.sqlite` 是已有项目库。运行部署命令的 UID/GID 需要对 `data/` 有读写权限、对 `workspace/` 有读取权限。不要复制正在运行的 SQLite 文件作为部署方法。

## 启动与查看

在仓库根目录设置以下环境变量；路径示例只表达格式，应替换为实际专用 daemon 与运行目录：

```bash
export CREWOS_PREVIEW_ROOTLESS_SOCKET=/run/user/1000/crewos-preview/docker.sock
export CREWOS_RUNTIME_ROOT=/srv/crewos
export CREWOS_PREVIEW_DOCKER_BIN=/usr/bin/docker
npm run preview:compose -- up
npm run preview:compose -- ps
curl -f http://127.0.0.1:4871/healthz
```

部署入口先检查 socket 与 rootless 状态，拉取固定 digest 的 Node 镜像，然后在**同一个专用 daemon**上构建并启动 Compose。网关只向宿主回环地址发布 `4871`；socket proxy 不发布宿主端口。预览容器没有宿主端口，只连接自己的内部网络；网关临时接入该网络。网关镜像包含已锁定的 Docker CLI；容器内不挂 Docker socket。

## 创建与回收预览

在项目状态为 `done`、最终发布关口有批准事件、团队包与锁定哈希一致，且已生成 `app/server.mjs` 与 `app/public/index.html` 时执行：

```bash
npm run preview:compose -- launch <project-uuid>
```

命令返回 `http://<租约ID>.localhost:4871/` 格式的预览 URL 和到期时间。使用前须确认本机浏览器将 `*.localhost` 解析到回环地址；每个租约有独立浏览器源，支持应用的同源请求与绝对路径。随机租约 ID 仅用于临时预览；默认有效 30 分钟。检查完成可立即执行 `npm run preview:compose -- release <lease-uuid>`。服务每 60 秒扫描过期、停止和失败租约；网关在项目停止或租约过期时立即拒绝新请求。`npm run preview:compose -- sweep` 可手动触发回收；`npm run preview:compose -- down` 关闭网关与代理。

网关只接受约束后的 GET/HEAD/POST，并给所有响应设置 CSP sandbox、不转发请求 Cookie 和上游 `Set-Cookie`、不开放 CORS、限制文件类型与体积。模型产物运行于固定 Node 镜像、非 root、只读根文件系统、去权限和限资源容器中。加载器在无网络容器中把已校验产物放入租约专用具名卷，预览容器只读挂载。

## 当前验收边界

本地 Colima 是共享 daemon，已确认部署脚本会拒绝它；因此尚未完成专用 rootless daemon 上的 Compose 正向联调、socket proxy 越权负向测试、真实浏览器 CSP/iframe 走查与备份恢复。详细证据与剩余门禁见[PR13 验收记录](../implementation/preview-compose-acceptance.md)。
