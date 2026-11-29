# Pi 五角色本地预检与崩溃恢复候选记录

日期：2026-11-30。运行环境为 PR13 独立工作树、忽略提交的隔离 SQLite/工作区、`opencode-go/kimi-k3.1-pro` 与固定 `node@sha256:dc26ae92…061c54` 无网 Docker 镜像。五角色包只在本地副本将运行时改为 Pi；合成负责人选择默认澄清项，文档接收器是明确标记的本地替身。未发送飞书消息、未创建云文档，也未停止主线常驻服务。

## 失败轨迹与根因

| 运行 | 现场结果 | 判定 |
| --- | --- | --- |
| gpt-6-luna，原单步 $0.45 | 协调官工具调用后未提交完整输出，`PI_REQUIRED_WORK_MISSING`；已知费用 $0.00192767，没有书签 | 模型首节点未通过 |
| Kimi，原单步 $0.45 | 前两角色完成；研发连续 4 次测试失败、1 次编辑锚点错误后触发共用的 `PI_TOOL_REJECTION_LIMIT`，累计 $0.472458 | 可修正测试失败与工具拒绝错误共用计数，提前停止 |
| Kimi，分开计数后仍为 $0.45 | 前两角色完成；研发仍在修复时达到单步预算，状态 `budget_paused`，累计 $0.577884，没有研发书签 | 预算门禁正确；Pi 当时缺负责人预算重启 |
| Kimi，隔离单步 $0.80 | 研发 8 次 `test` 均失败，最终 `PI_REQUIRED_WORK_MISSING`，累计 $0.663646 | 后续安全诊断确认每次容器均找不到测试文件，不应归因于生成代码 |
| Kimi，安全诊断复跑，单步 $0.80 | 5 次容器均 `exitCode=1`、测试数为 0，没有语法或断言错误；同一镜像在 macOS 系统临时目录返回 `Could not find 'tests/server.test.mjs'` | 当前 Colima 不挂载该系统临时目录；工作树忽略的 `data/` 路径用合成测试实测 `exitCode=0`、1 项通过 |
| Kimi，修正挂载，单步 $0.80 | 研发实际进入测试：2 次模块缺失、3 次 `ENOENT`、2 次超时；第 8 次 14/14 项通过，但模型随后再次改源码，第 9 次出现语法错误，最终 `PI_ROUND_LIMIT`，累计 $0.541268 | 门禁正确拒绝最后一次修改后未复测通过的代码；已加强 Pi 绿测回执与结束提示 |
| Kimi，缩小为合成待办清单，单步 $0.80 | 仅首角色完成；架构产物最终缺少 Zod 或 JSON Schema，`SCHEMA_REQUIRED`；累计 $0.139678，未进入 Docker 节点 | 纯校验正确拒绝缺少声明契约的产物，五角色闭环仍未通过 |
| Kimi，Pi 草稿反馈后，单步 $0.80 | 前两角色完成；研发 7 次无网 Docker 测试均为单个 `ERR_MODULE_NOT_FOUND`，最后 `PI_ROUND_LIMIT`；累计 $0.0294294 | 草稿反馈修通架构节点，研发仍未通过 |
| Kimi，受限诊断复跑一次，单步 $0.80 | 前两角色完成；研发 8 次无网 Docker 测试中第 1 次 `ReferenceError`，后 7 次缺少模块，最后 `PI_ROUND_LIMIT`；累计 $0.02636983 | 保留的隔离草稿显示测试文件从 `tests/server.test.mjs` 用 `createRequire` 加载 `../app/server.js`，实际声明并写入的是 `app/server.mjs`；复跑同一草稿确认缺失 `/work/app/server.js`，引用者 `/work/tests/server.test.mjs` |
| Kimi，声明路径提示修复后，单步 $0.80 | 前两角色与第一关口通过；研发 5 次无网 Docker 测试依次通过 8/10、9/10、9/10、9/10、9/10 项，最终 `PI_ROUND_LIMIT`；累计 $0.03027415 | 路径错误已消失；当前草稿的唯一失败用例要求 `/app.js`，但模型生成的服务端从不存在的 `app/public/app.js` 读取。锁定包仅声明 `app/server.mjs`、`app/public/index.html`、`tests/server.test.mjs`，未声明第四个静态文件；研发、审计和交付书签均未产生 |
| Kimi，静态引用反馈后，单步 $0.80 | 前两角色与第一关口通过；研发首次真实无网 Docker **12/12** 通过，但正式 `no_todo_or_mock_hardcode` 把待办业务的合法小写 `todo` 词误判为 `PLACEHOLDER_CODE: app_server`，累计 $0.01794002；无研发书签 | 保留现场的 `app/server.mjs` 有 42 处 `todo` 业务词、0 处大写 `TODO`、0 个占位注释、0 个恒真断言。沙箱和模型生成文件本身均不是失败原因 |
| Kimi，占位误报修复后，单步 $0.80 | 协调、架构、研发通过；独立审计第一次 `BLOCK` 后研发返工并再次通过，第二次审计仍 `BLOCK`；第三轮研发先后有真实 Docker 10/10，通过后继续修改，最终测试为 7/9 并触发 `PI_ROUND_LIMIT`；累计 $0.06487052 | 两次 `sandbox_test` 与两次 `audit_sandbox_test` 均为通过的无网容器回执；两次审计报告真实发布但结果 `BLOCK`，未进入文档和第二关口。第三轮研发未写完成书签，未闭远端尝试停在 `MODEL_ATTEMPT_UNKNOWN_OUTCOME`，不自动重发 |

脚本现于模型调用前先在同一隔离目录、同一无网镜像执行一项挂载可见性测试；失败直接返回 `PI_DOCKER_MOUNT_UNAVAILABLE`。零模型 `node scripts/pi-docker-diagnostic-check.mjs` 另证实 `.agent-tools/implement_app` 挂载到 `/work` 后正确的 `../app/server.mjs` 可通过 1/1，故意写错的 ESM 和 `createRequire` 相对 import 都能定位为受限容器内路径，主机绝对路径会脱敏。Docker 的 stdout/stderr 均进入测试失败工具回执；此前根因是 Pi 提示只给产物 ID、没有给声明路径，模型猜了 `.js`。现已把上游和输出的 `ID → path` 放进 Pi 提示并在后续真实模型测试中消除了此路径错误。研发测试仍保留八次可修正失败、四次其他工具拒绝、24 轮、48 次工具、10 分钟和费用上限，且最后一次源码修改后必须再次绿测。后续预检仍要求五角色、至少八项独立测试和原工作流验证器；会议室需求尚未通过。

上述路径提示修复已在下一轮真实模型中验证：测试可运行 10 项，未再出现缺失 `server.js`。最后一次失败留在本机忽略提交的 `data/pi-five-role-local-hwMn08`；零模型重测当前草稿仍为 9/10。三个隔离草稿的 SHA-256 分别为 `app/server.mjs` `f6d17e1ef1d9e38fb5f3316039a6c70f1bec79ef6d1a16f8436545790c9415b4`、`app/public/index.html` `c7f5a1ce9e8f0132e3d996bb5aa958f75d153089ac21c79eaa8ec6fec0d6d045`、`tests/server.test.mjs` `d055d34bfc4e6ed06d3309d653302e89102e9bf866274c92402847764d29d0f3`。本轮未覆盖审计、交付文档或第二关口；要么把页面脚本写在已声明的 HTML 内，要么经包规格变更正式声明新静态资源，不能把缺文件测试算通过。

该失败后，五角色包的研发节点显式声明 `declared_client_assets_only`，通用规则按锁定的 HTML/产物路径检查显式脚本与样式表引用，并拒绝协议相对地址、URL scheme 和 `<base href>`。Pi 写入或编辑隔离 HTML 时就收到 `STATIC_ASSET_UNDECLARED` 并可同会话内联修复；Messages 在结束草稿时也能返修，工作流发布前复核。零模型回归覆盖未声明引用、已声明静态文件、内联脚本、路径无关性、绕过执行器后仍不能发布，以及 Pi 工具回合修复；后续真实 Kimi 已产生通过的 10/10 和 12/12 研发测试。该规则不解析内联 module import、CSS `@import` 或图片/媒体引用；飞书链路仍未验收。

最新 12/12 的草稿证明静态引用返修已进入真实模型回合，随后暴露原占位校验误报。现将 `no_todo_or_mock_hardcode` 收窄为引号外的明确占位注释与恒真断言，并以保留的同一草稿运行 `node scripts/pi-retained-builder-validation.mjs data/pi-five-role-local-VWAMBc`：**模型调用 0、固定无网 Docker 12/12、研发完成书签 1、正式发布文件与原草稿哈希相同**。三份草稿 SHA-256：`app_server` `ba9c817c840b6d17c7b0648ece339d42bb3b1253b203ab3731addad82fdc8249`、`app_html` `337ff67ada49af0c44cae1653387445884aa259a97333183938048c622e2864b`、`app_tests` `71eb4c921d8378abdc30ba80202d8239bc609bc1896275b10c2bc122da9e266a`。此零模型验收只覆盖研发发布前校验；审计、文档、第二关口仍未完成。

修复后的一次全新预检保留在本机忽略提交的 `data/pi-five-role-local-EdaMWs`：它真实走到审计阻断及声明式返工，证实首轮与第二轮已发布源码的独立沙箱均通过，但两次审计 `BLOCK` 后第三轮研发继续修改，最后一次测试未通过，安全门禁正确阻止发布。第三轮事件中有 6 次测试失败、2 次编辑锚点不唯一；事件不保留具体断言正文，不能据此推断某一行源码是唯一原因。报告没有人工确认审计 `BLOCK` 的业务判断，也没有模拟下游成功。

独立走查进一步发现 Pi 研发返工提示没有读到上游审计 `BLOCK` 正式报告，而 Messages 路径已有此反馈。因此两次审计后的 Pi 返工实为盲改。现按锁定工作流 `review.onFailRetry` 与同项目审计返工路由定位正式审计产物，核对修订 hash、目录权限、BLOCK 首行和 16 KiB 上限后把报告作为不可信业务证据放入 Pi 提示；提示要求先读保留草稿、针对意见定点修改、未改产物按原文重新提交并复测。零模型回归真实执行 `BLOCK → Pi 研发提示 → read_file/edit_file/test → 完成书签`，另覆盖报告篡改和超长时模型调用为零。

独立复查又指出 `maxAutoRetries=0` 时没有 `audit_blocked` 事件，原实现会漏掉负责人 `/retry` 的审计意见。现将 0 设为合法工作流上限，识别 `audit_retry_exhausted → audit_manual_repair` 的同项目、同 reviewer 人工返工；自动返工则绑定紧邻的 `audit_blocked → step_completed` 入站路由，之后另一节点进入研发时不复用陈旧 BLOCK。零模型 harness 覆盖 0 次自动返工、越权 owner 被拒、人工返工提示含已发布意见、定点编辑与复测，以及旧报告被新路由覆盖。完整 `npm test` 为 **235/235**；仍未用真实模型复测审计返工，不能宣称五角色全链通过。

## 付费尝试恢复门禁

Pi 在真实 `session.prompt` 前写 `agent_attempt_started`；只有费用与节点终态同事务记录后才写 `agent_attempt_closed`。重启遇到未闭合尝试时置 `MODEL_ATTEMPT_UNKNOWN_OUTCOME`，第二运行器不调用模型，群内提示核对费用，普通 `/retry` 被拒。真实 runner 中 `session.prompt` 抛错时也会在同一事务写此状态，保留原始失败事件；关闭第一 SQLite 连接、重开第二连接后的回归验证了零重发、账单调和与负责人显式重试。内核方法 `reconcileUnknownAttempt` 仅供本机运维在核对供应商账单后登记未入账金额与引用；调和后仍失败，负责人还须显式 `/retry` 才启动新计费尝试。达到项目总预算则转预算暂停。该方法尚无飞书命令或卡片，不构成用户侧中断恢复闭环。

Pi 预算暂停的新尝试复用既有负责人 `/budget raise ... restart` 门禁：按具体角色运行时检查适配器支持、验证未发布草稿哈希，重新提交全部输出并重测。它不复用旧模型会话，也不抹除原费用。定向回归覆盖两 SQLite 连接恢复零重发、模型已返回但未提交书签的崩溃窗、调和幂等/越权/预算边界、草稿篡改零模型调用、路由器不能给 ACP/Gateway 误放行，以及未知结果的群内回执。这仍是故障注入与离线契约测试，不证明真实 kill -9、供应商账单对账或飞书恢复交互已验收。

Pi 候选当前固定一个 `modelId`，没有按角色模型覆盖；未将其描述为可配置的多模型队伍。`/stop` 后若供应商结果不确定，已知费用会入账，但停止态未闭合尝试尚无内核调和入口，需在服务外核账。真实飞书五角色候选包、独立数据库与单群测试策略已准备，但仍未启动第二长连接，等待本地完整预检与独立复查。
