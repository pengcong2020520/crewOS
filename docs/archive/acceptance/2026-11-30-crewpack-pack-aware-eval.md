# CrewPack 团队包感知发布验收（2026-11-30）

本记录对应 PR09 的加强门禁。同步当时最新主分支后运行 `npm test`，144/144 通过；随后以 `node --env-file=<本机密钥文件> scripts/crewpack-live-preflight.mjs` 请求真实 Anthropic Messages 兼容模型，五道连通性题全部通过，输出 `crewpack_connectivity_preflight_passed`。这一步没有生成报告、签名或正式包。

正式验收使用 `scripts/crewpack-pack-acceptance.mjs`：脚本在独立临时目录复制 `mvp-fullstack-crew@0.2.1`，为 `clarify_scope`、`design_contract`、`implement_app`、`independent_audit`、`compose_delivery_doc` 各设置一道带断言的场景题。CLI 从该团队包逐角色加载 `IDENTITY.md`、`SOUL.md`、`AGENTS.md`、声明技能和 Wiki，遍历两道人工关口及任务/审计的成功路径，形成节点上下文摘要。五题经真实 `anthropic:messages:gpt-6-luna` provider 运行并全部通过，签名报告为 `schemaVersion:2`、`evaluationKind:pack-aware`、`evaluatedNodes:5`，`evaluationScope` 明确为团队包自行声明的模型用例与离线本体/工作流图检查，绑定包内容 SHA256 `8a838367…f79832` 和 harness SHA256 `4288c467…210e5b`。

同一脚本随后打出 `evalPassed:true` 正式 ZIP，在干净宿主目录 `doctor` 返回 `ok:true`，`install` 安装 `mvp-fullstack-crew@0.2.1` 成功。补齐本地文件引用和 schema 引用防护后再次实跑，正式 ZIP SHA256 为 `7c83297e…45bbca`；报告 UTC 时间为 `2026-11-29T17:34:36.489Z`。首次五角色运行的架构题未通过，原断言只接受 `z.object`，但节点同时允许 JSON Schema；该失败没有签发报告。将断言改为与节点契约一致的二选一后，复跑全绿才签发。原始模型响应和密钥未写入仓库。

安全回归使用合成 `FEISHU_APP_SECRET=synthetic-canary`，确认它不进入 Promptfoo 子进程环境；配置中的 `{{ env.FEISHU_APP_SECRET }}`、`{{ env | attr(...) }}`、Nunjucks `{% include ... %}`、`vars.question` 与断言中的 `file://` 本地文件引用均在调用模型前拒绝。`pack` 对本体或 Wiki 变化重新计算摘要并拒绝旧报告；即使构造与源码哈希一致的本地签名报告，`doctor/install` 仍独立拒绝含 TODO 的技能。离线单测的人工 HMAC 报告只验证签名、ZIP 与安装逻辑，不能代替上述真实模型运行。

本次验收证明本地团队包上下文进入真实模型请求、包自声明场景题通过、工作流图离线遍历，以及 CLI 的正式打包与安装。它没有运行五角色完整项目，没有连接飞书、Docker 或 ACP，也没有验证真实产物质量或模型对所有技能的遵循。对应外部模块仍以各自 harness 验收。
