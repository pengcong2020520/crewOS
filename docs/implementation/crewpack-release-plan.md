# PR09 · crewpack 发布闭环

## 目标与顺序

先提供 `crewpack init → doctor → eval → pack → install` 的可复现本地路径。团队包仍在 `crews/<packId>/` 内；评测报告必须绑定包内容哈希，内容变化后自动失效。此 PR 不把静态体检或离线替身说成真实 Agent 评测。

## 契约

1. `init <id> [--template <pack>]` 在空目录原子生成声明式草稿与三道基础考题；默认模板保留可见的待定字段，`doctor` 在人工/造队流程补齐前明确不 ready。只能创建 `crews/<id>/`，拒绝路径穿越、符号链接与覆盖。
2. `eval <pack> --host <host.json>` 先执行 parser、反空壳、环境能力和文件白名单检查，再离线加载全部角色身份、技能和 Wiki，遍历工作流图，检查每个可达执行节点都能到达完成节点且成功路径无循环。固定 prompt 将对应节点上下文注入每题，固定版本 Promptfoo 对真实 provider 运行至少五题，覆盖全部可达 task/review 节点及正常、格式、拒绝、越权类别。零跳过、全部通过才签发带节点证据和包哈希的 v2 报告；模型凭据不进入报告或压缩包。纯 provider 五题只是 `connectivity preflight`，不签名。
3. `pack <pack> --report <report.json> --out <file.crew.zip>` 重新计算包哈希和本体/工作流 harness 证据，与报告严格相等，且 report 全绿、非过期、来自正式 `eval`；再以现有白名单与确定性 ZIP 生成 `evalPassed:true` 锁文件，连同报告摘要和用例配置哈希签入 lock。草稿路径继续输出 `evalPassed:false`。不能用调用者传来的布尔值解锁。
4. `doctor <archive> <host.json>` 校验 ZIP 安全、所有文件哈希、角色资产、评测凭据与目标环境。`install <archive> <host.json> <destination>` 只接受 doctor ready，解压到同盘临时目录、再次校验、原子移入 `crews/<id>/`；已存在版本拒绝或显式以版本目录安装，失败无半包。安装后的包不自动接管现有项目；群切包仍走 PR04 的 `channels` 配置和项目锁定。

## Harness

- 任一执行节点缺题、五题有一题失败/跳过/超时、只做 provider 连通性检查、报告哈希或本体/工作流证据与包不一致，均不得产出正式包。
- Promptfoo 子进程环境采用最小白名单，禁用环境变量模板；合成飞书密钥 canary 不进入子进程，配置的 Nunjucks include/attr 语法被拒绝。
- 对同一输入两次打包字节相同；`.env`、SQLite、scratch、工作区草稿和符号链接不入包。
- ZIP 路径穿越、大小炸弹、重复大小写路径、篡改哈希、缺宿主能力均拒绝安装；安装中断回滚、旧项目仍引用旧哈希。
- 在真实 provider 上对五角色可达节点运行五题并留脱敏报告，另用干净目录完成导出、doctor、安装和复跑；离线单测只验证门禁实现。

## 未决边界

原始规范的 `Promptfoo` 示例与当前 CLI 不是可直接执行契约。固定 `promptfoo@0.126.0`，使用其[CLI 参数](https://www.promptfoo.dev/docs/usage/command-line/)和[JSON V3 输出契约](https://github.com/promptfoo/promptfoo/blob/main/site/docs/integrations/ci-cd.md)，同时检查逐题 `success`、汇总 `successes/failures/errors`、零缓存、题目/配置/provider 一致性；不能只看退出码。没有模型凭据时 `eval` 应显式失败，不能用 `LocalHarnessExecutor` 冒充正式门禁。默认 `init` 只产生草稿，本体内容由 CrewForge 或作者补齐。

本地发布链路的[可复制命令](../reference/crewpack-cli.md)和[团队包感知实测](../archive/acceptance/2026-11-30-crewpack-pack-aware-eval.md)已记录；此前只验证网络连通性的[初版预检](../archive/acceptance/2026-11-30-crewpack-real-provider-eval.md)保留为历史。当前签名密钥仅在评测机器本地；跨机器分发需重新评测签发或后续引入可信发布者公钥。团队包评测覆盖本体与工作流图及五个真实模型场景，不代表团队在真实飞书项目中的端到端表现。
