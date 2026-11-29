# PR09 · crewpack 发布闭环

## 目标与顺序

先提供 `crewpack init → doctor → eval → pack → install` 的可复现本地路径。团队包仍在 `crews/<packId>/` 内；评测报告必须绑定包内容哈希，内容变化后自动失效。此 PR 不把静态体检或离线替身说成真实 Agent 评测。

## 契约

1. `init <id> [--template <pack>]` 在空目录原子生成声明式草稿与三道基础考题；默认模板保留可见的待定字段，`doctor` 在人工/造队流程补齐前明确不 ready。只能创建 `crews/<id>/`，拒绝路径穿越、符号链接与覆盖。
2. `eval <pack> --host <host.json>` 先执行 parser、反空壳、环境能力和文件白名单检查，再通过固定版本 Promptfoo 运行 `evals/promptfooconfig.yaml` 中的真实 provider 用例。必须有不少于五道有效黄金题，覆盖正常业务、格式、拒绝/越权；零跳过、全部通过才产生报告。报告记录 pack 内容哈希、配置哈希、provider 类型、用例数/结果、工具版本与时间。密钥值不进入报告或压缩包。
3. `pack <pack> --report <report.json> --out <file.crew.zip>` 重新计算包哈希，与报告严格相等，且 report 全绿、非过期、来自 `eval`；再以现有白名单与确定性 ZIP 生成 `evalPassed:true` 锁文件，连同报告摘要和用例配置哈希签入 lock。草稿路径继续输出 `evalPassed:false`。不能用调用者传来的布尔值解锁。
4. `doctor <archive> <host.json>` 校验 ZIP 安全、所有文件哈希、角色资产、评测凭据与目标环境。`install <archive> <host.json> <destination>` 只接受 doctor ready，解压到同盘临时目录、再次校验、原子移入 `crews/<id>/`；已存在版本拒绝或显式以版本目录安装，失败无半包。安装后的包不自动接管现有项目；群切包仍走 PR04 的 `channels` 配置和项目锁定。

## Harness

- 五题有一题失败、跳过、超时、只做静态检查、报告哈希与包不一致，均不得产出正式包。
- 对同一输入两次打包字节相同；`.env`、SQLite、scratch、工作区草稿和符号链接不入包。
- ZIP 路径穿越、大小炸弹、重复大小写路径、篡改哈希、缺宿主能力均拒绝安装；安装中断回滚、旧项目仍引用旧哈希。
- 在真实 provider 上运行五题并留脱敏报告，另用干净目录完成导出、doctor、安装和复跑；离线单测只验证门禁实现。

## 未决边界

原始规范的 `Promptfoo` 示例与当前 CLI 不是可直接执行契约。固定 `promptfoo@0.126.0`，使用其[CLI 参数](https://www.promptfoo.dev/docs/usage/command-line/)和[JSON V3 输出契约](https://github.com/promptfoo/promptfoo/blob/main/site/docs/integrations/ci-cd.md)，同时检查逐题 `success`、汇总 `successes/failures/errors`、零缓存、题目/配置/provider 一致性；不能只看退出码。没有模型凭据时 `eval` 应显式失败，不能用 `LocalHarnessExecutor` 冒充正式门禁。默认 `init` 只产生草稿，本体内容由 CrewForge 或作者补齐。

本地发布链路的[可复制命令](../reference/crewpack-cli.md)和[真实 provider 验收](../archive/acceptance/2026-11-30-crewpack-real-provider-eval.md)已记录。当前签名密钥仅在评测机器本地；跨机器分发需重新评测签发或后续引入可信发布者公钥。现有五题验证网络模型调用及 CLI 门禁，不代表团队角色在真实飞书项目中的端到端表现。
