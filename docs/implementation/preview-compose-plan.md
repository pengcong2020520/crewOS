# PR13 · 独立预览与生产编排计划

## 安全边界

1. 飞书/工作流服务、Web 指挥台与预览内容分开：控制面监听 `127.0.0.1:4870`，预览网关监听 `127.0.0.1:4871`。每个预览租约使用 `<租约ID>.localhost:4871` 独立浏览器源，既支持应用同源请求与绝对路径，也不共享项目间浏览器存储。预览响应强制 CSP sandbox，网关不转发 Cookie 或上游 `Set-Cookie`；指挥台 iframe 只给 `allow-scripts allow-forms allow-same-origin`，其源与控制面不同。
2. 模型生成的 HTML/JS 只能在预览容器内运行。业务容器不挂 Docker socket；创建与删除容器经过独立控制面，控制面只接受固定镜像、固定资源限额、每租约独立内部网络与只读专用具名卷。产物由无网络加载器写入卷。任何客户端传入的 Docker 选项都拒绝。
3. `docker-socket-proxy` 仅连接专用 rootless Docker daemon。代理的路径开关并非逐资源授权：`POST=1` 可修改 daemon，`CONTAINERS=1` 可读容器资料。专用 daemon 的 socket 未明确提供时，Compose 不启用预览控制面；不回退到 `/var/run/docker.sock`。
4. 每个预览租约绑定项目、已批准的发布关口、固定制品哈希与到期时间。停止、过期、异常关闭和启动恢复都回收容器；回收结果入事件账本。

## 实施顺序

1. 完成 `:4871` 独立源静态/代理网关：严格 project ID、租约与路径检查，禁止目录穿越、软链接和超限文件，设置 CSP、`X-Content-Type-Options`、`Referrer-Policy`、无 Cookie 与无 CORS。
2. 增加预览租约表、批准关口校验、终止/重启回收及 `/stop` 取消语义；每个容器只有固定的 `crewos.managed/kind/project_id/lease_id` 标签和随机不可猜的租约 ID。自动触发启动仍待接线。
3. 增加固定模板的容器控制器与 Compose 拆分网络，要求专用 daemon socket。预览部署命令只允许在 Linux daemon 所在主机或同一 VM 执行；同一 socket 路径必须同时供 CLI 连接和容器 bind，拒绝把 macOS 的转发路径当作 daemon 内路径。Lima 烟测需去掉模板默认的 HOME 挂载，仅映射干净代码及必要运行目录；生产仍需独立 OS 账户和原生文件系统。每租约网络只连接其预览容器和网关；socket proxy 只在控制网络。无外联、非 root、只读、限资源，提供健康检查与超时回收。
4. 验证跨源隔离、XSS 负向用例、代理非法 API/容器逃逸请求、过期租约、重启恢复、数据库备份恢复。只有真实 Docker 与浏览器证据齐全才解 Draft 并合并。

## 依赖与验收状态

依赖 PR12 的指挥台 iframe 与 PR08 的卡片发布关口。此计划先于实现记录，不能作为功能通过证据。本机已在隔离 Lima VM 内完成专用 rootless daemon 的 Compose 烟测；生产独立 OS 账户、原生文件系统和真实项目发布仍需另行验收，详见[验收记录](preview-compose-acceptance.md)。

参考：[Docker rootless 模式](https://docs.docker.com/engine/security/rootless/)；[Tecnativa socket proxy README](https://github.com/Tecnativa/docker-socket-proxy)；[容器读取暴露问题](https://github.com/Tecnativa/docker-socket-proxy/issues/182)。
