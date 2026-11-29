# 19-web-console · 指挥台与增量事件

状态：施工中。当前切片已实现本机只读项目看板、基于 `project_events.seq` 的 SSE 与有效租约的 W-07 iframe 入口；尚未完成生产 SSO、产物 Diff、预览服务真实 rootless 联调和管理操作。

## Spec

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L1，里程碑 M3，目标源码 `web/server.ts`。
- **责任与外部契约**：以 SQLite 单调 seq 提供 SSE 和项目看板；预览使用独立源与严格 CSP；所有管理写入鉴权。
- **依赖边界**：仅依赖协议层和已验收的上游模块；与飞书、模型、Docker 等外部系统的交互必须通过显式适配器。

## Plan / Tasks

1. 固定输入输出类型、失败语义和持久化字段，并补对应测试夹具。
2. 实现 W-01～W-12 逐组件分批；先事件流和项目详情，后知识库/评测工坊。
3. 更新本页实测命令、环境和证据，再运行完整 `npm test` 回归。

PR12 的 :4870 数据、鉴权与 W-01～W-12 分片施工见[Web 指挥台计划](../implementation/web-command-console-plan.md)。若 PR11/13 的来源账本或预览服务尚未接通，相关组件须明示未配置，不得以假数据宣称完整。SSE 以 `project_events.seq` 补齐和去重，写 API 在身份验证完成前关闭。

当前代码只监听 `127.0.0.1:4870`：W-01 群选择、W-02 运行车道快照、W-03 项目看板、W-04 锁定包角色、W-05 工作流与步骤书签、W-12 账本和执行记录从现有数据库读取。W-06 显示已入库的产物修订元数据和飞书文档链接；当前工作流尚未写入 `artifact_revisions`，因此 Diff 仍未完成。W-07 仅对真实健康租约显示 iframe，W-08～W-11 明示未接通。前端所有项目标题与角色名用文本节点渲染；服务端限制 Host、Origin、准入群、GET 方法和 CSP。生产对外开放必须先完成 SSO 与授权，不能直接把本机服务绑定公网。

PR12 复查要求：无身份验证的本机指挥台只能显式开启，常驻飞书服务默认不开；Host/Origin 检查不能当作本机进程鉴权。项目列表与详情均从 `project_refs` 输出同一短编号。SSE 自动重连必须以浏览器的新 `Last-Event-ID` 为准，覆盖初始 URL 中已过时的 `sinceSeq`；前端将多次事件合并为单个进行中的快照刷新，并只渲染不早于已展示 `seq` 的结果，避免旧请求覆盖新状态。

PR08 合并后的短编号契约：`GET /api/snapshot` 的每个项目和 `GET /api/projects/:id` 的 `project` 都返回相同的 `code`（例如 `P-0001`），从持久 `project_refs.seq` 读取；界面直接显示这个编号，不再回退到 UUID 前缀。项目查询仍使用内部 UUID 路由，展示编号只用于人机识别。

PR13 的 W-07 增量只读取当前项目的健康、未过期预览租约，返回服务端固定构造的 `<租约ID>.localhost:4871` URL。前端只在有效租约存在时创建带 `sandbox="allow-scripts allow-forms allow-same-origin"` 的 iframe；无租约时展示启动说明。每个租约有独立浏览器源，使应用的绝对路径与同源 `fetch` 可用，且不同租约不共享浏览器存储。指挥台 CSP 只允许 `*.localhost:4871` 成为子框架来源，预览响应另设 CSP sandbox 和拒绝 Cookie；W-07 不增加写 API、Docker 控制权或指挥台公网访问。

## Harness 验收

断线用 Last-Event-ID 补齐无重复；静置不轮询；预览脚本不能读取控制台 Cookie；未经授权不可改预算。

当前自动化证据：`test/web-console.test.ts` 使用真实 SQLite 验证准入群隔离、只读方法、Origin 拒绝、CSP、SSE 历史补齐与新事件推送，并检查车道占用变化不修改持久事件 seq；新增 opt-in、浏览器真实重连游标、快照并发及列表/详情短编号一致性测试后，`npm test` 136/136。本机真实数据库 HTTP 预检见[验收记录](../archive/acceptance/2026-11-30-web-console-local-readonly.md)。尚未做浏览器视觉验收、真实多群项目联调和生产 SSO。

复查 harness 再覆盖：同一 URL 带 `sinceSeq`、请求同时带更新的 `Last-Event-ID` 时不重复旧事件；页面并发刷新保持 `seq` 单调；首个和后续项目均显示稳定的 `P-0001` 类编号；未显式启用时飞书服务不监听 `:4870`。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。
