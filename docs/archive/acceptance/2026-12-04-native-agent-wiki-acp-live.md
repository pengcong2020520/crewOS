# 原生 Agent、Wiki 与 ACP 真实链路验收 · 2026-12-04

本记录是个人测试租户内的合成项目现场回执，不是原始四册规范的改写。业务群为「ai 团队测试」，业务 Bot 为「AI 产品经理」；管理员 Bot 只在「CrewOS 管家隔离联调」使用。操作通过已登录负责人的官方飞书浏览器入口完成，常驻执行环境是 Lima `crewos-resident` 的原生 ext4、Node 24.22.3、业务／管理员双 WS 与独立预览 UID。Mac 同名目录是另一份冷控制 checkout，未作为活库。

## 项目与锁定版本

| 对象 | 现场值 |
| --- | --- |
| 原项目 | P-0019，`3f47bd9d-2ff2-4723-815c-79e3384c224a`；没有新建替代项目 |
| 锁定团队 | `studio-native-wiki-20261204@0.1.0`，pack hash `d53b0caeeaa0e61f3af962e221c94a04d7c5bbf475fc222b669f5266f245c1a7` |
| 运行候选 | 原生链候选 PR57–83；本次发现的管理员 Web 卡恢复缺陷另由 [PR84](https://github.com/pengcong2020520/crewOS/pull/84) 修复 |
| 模型费用口径 | `gpt-6-luna` 低成本真实路由；项目账本是本地估算，实际费用以服务商账单为准 |

五个角色都出现本角色 `external_wiki_retrieval` 事件：coordinator `1477/1511/1527`，spec `1559/1588`，builder 最近一次 `2174`，audit `2211`，docs `2234/2262`。检索命中来自锁定包的角色独立索引，docs 手册末尾五个 Wiki refId 与自身命中相符。角色包声明各自 Skill；工具事件只记录读写结果，未保存每次读取的文件路径，所以不能把它写成“逐个 Skill 文件读取回执已核实”。

## 从原项目恢复到终审

| 关口 | 实际回执 |
| --- | --- |
| 原 ACP 未决费用 | 供应商补充终账 `$0.00047561` 经人工核对计划一次性入账；原 10 条尝试整行未改，P-0018／P-0020／P-0021 的账本行与总额未改。原 P-0019 `unknown` 状态保留，未用 SQL 翻转或重派。 |
| 负责人重试 | 同一飞书话题真实 `/retry P-0019`；早期测试路径、页面忙碌状态与根路径方法缺陷分别经 Docker／独立审计暴露并修复，没有采纳近似输出目录。 |
| 开发与测试 | 最终正式 `app/server.mjs`、`app/public/index.html`、`tests/server.test.mjs` 三文件发布；builder 与独立 audit 对同一 `v2:d3d18f35cd7db4c4eee70d5d1211eadf01e8e74f703e1eb8f4346d816a71f3d5` 源码各自运行 fresh Docker，均 `20/20`、退出码 0、未超时。测试含页面脚本在 DOM 替身中执行并连真实 JSON API；没有把它称为完整真实浏览器测试。 |
| 独立审计 | `audit/audit-verdict.md` v4 首行为 `VERDICT: PASS`，SHA `8a43438bb950…`，引用 auditor 自己的 Wiki 检索。报告如实注明非法 PORT、既存损坏文件和写盘失败未纳入 20 项动态测试。 |
| 文档初稿 | docs 角色自己检索 Wiki 并生成有目录、参数表、编号步骤及渲染图像的 Mermaid 数据流图。手册 v1 SHA `3a6a1704…8f3bcdf6`，一次投递至 [同一飞书 Docx](https://hcn9zwu8a0fz.feishu.cn/docx/WyqndCe04ojB9PxAiPSc4Wb9nse)，绑定版本 1／远端 revision 4。真实浏览器核对了目录、表格、图像和正文外观。文档标题沿用截断后的长项目标题，占三行；正文内标题与目录可读。 |
| 终审等待重启 | `waiting_gate/gate_release_accept` 且活动尝试、执行租约、活动预览、Docker 容器均为 0 时，依次重启 admin、business。新 PID `423914/424082`，双 WS ready、三个本机入口 200。重启前后项目、22 次尝试、636 个事件、5 个检查点、16 个修订、Docx 绑定及投递 outbox 七表整行规范化 SHA 完全相等；费用 `$0.15255619`、Docx ID／revision、原终审卡均未变。 |
| 负责人打回及原位修订 | 原话题真实 `/reject` 指出说明缺少大小写敏感全局去重、已完成便签仍占标题、409 后换标题。Bot 受理后只派发 docs 一次；v2 SHA `64e92060b6e33f35afcb2c5ff53b4b2cf7c2712ad1b949083ecbbf9755bede3f`，同 Docx ID 升到 revision 10，实际飞书页面可见新文字。app 与 audit 哈希不变，docs 新费用 `$0.00705026`。 |
| 最终批准 | 负责人在新的原话题卡点击「确认交付」，卡片变「✅ 已确认」；事件 `2287 gate_decision approve`、`2290 project_done`。P-0019 进入 `done`，最终本地累计 `$0.15960645`。 |

## 自动预览、双入口操作与回收

终审后事件 `2291 preview_auto_launch_started` → `2292 booting` → `2293 healthy` → `2294 preview_notice_sent`；Bot 在原话题给出 `http://539fa83f-8d9f-4237-b82f-63437fbd6b6b.localhost:4871/`，有效期至 19:43:28。租约制品 SHA `237faf4d…fb60` 与正式 server+HTML 重算一致，源码 SHA 与审计一致。UID1000 专用 rootless daemon 的应用容器、只读源码卷与内部网络标签都对应同一项目／租约；加载器已清理，应用无宿主端口、非 root、只读 rootfs。

真实外部 Chrome 页面和已选 P-0019 的 W-07 iframe 均显示该 lease ID 与两条初始便签。外部页面新增「外部入口验收 20261204-1914」，刷新 W-07 可见；W-07 将它标记完成，外部页面刷新后在「已完成」筛选可见；W-07 再新增「指挥台入口验收 20261204-1915」，外部页面刷新可见。应用契约只有新增、读取、筛选、标记完成，没有删除或任意编辑，故不宣称完整 CRUD。

负责人经飞书 `/console` 在业务群配对后，在指挥台核对 P-0019、`done`、到期时间与费用，并点击「停止预览」及确认。停止请求 `c7f112b6…` 仅尝试一次且为 `released`；事件 `2295 requested` → `2296 lease_released(owner_request)` → `2297 stop_completed` → `2298 preview_notice_sent`。旧 URL 真实 HTTP 404、正文 `PREVIEW_NOT_FOUND`；专用 daemon 的应用／加载器容器、数据卷、租约网络均不存在，活动租约与待处理停止请求为 0。项目仍 `done`、费用 `$0.15960645`、Docx ID 与版本 2／revision 10 不变。

## 独立急停与保留边界

P-0022 是另一个合成项目，真实 ACP builder 尝试 `78d73ae8-1a3a-43a4-9272-fa7191080980` 在 17:50:10 已派发；负责人于 17:51:57 在飞书执行 `/stop P-0022`，随后的 `ACP_ABORTED` 于 17:51:58 按已知 `$0.01290005` 结算一次，项目停在 `implement_app`。项目累计 `$0.02489405`，含此前 coordinator／spec 尝试；停止后未产生新的 ACP 尝试，相关本地资源已清理，故没有把“已停止”回帖单独当成在途停止证据。P-0021 的 OpenClaw 在途停止另有已知 `$0.00117118` 与未核费用；P-0018 同样有未核费用。两者均未被本轮重试或自动对账。

本轮验证了个人测试租户的合成资料、固定团队包、独立 Docker 与本机回环预览。未验证物理 Linux 主机故障、租约自然到期、生产 SSO 或真实业务数据。管理员服务重启时发现 Web Studio `web:<UUID>` 发布标记被误送飞书卡恢复 API、持续返回 400；它不影响 P-0019 的独立业务关口。[PR84](https://github.com/pengcong2020520/crewOS/pull/84) 的新回归先复现再修复，host `npm test` 为 `692/692`、PR 检查 `5/5`。仅将五个受控文件覆盖到 guest，管理员于 19:23:36 重启为 PID `431455`，业务与预览未停；管理员跨三个以上 30 秒恢复轮次，WS ready 且无 `web:`／HTTP 400 日志。部署前后 P-0019 七表、Web 发布会话、管理员回执、Web 请求及评测记录共 11 组规范化行哈希相等；环境、bridge 与公开 override 哈希不变，三个服务端点均 200，活动资源为 0。该现场回归只证明本次 Web 标记误恢复缺陷已消除，不替代其他管理员故障注入验收。
