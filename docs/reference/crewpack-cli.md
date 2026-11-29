# CrewPack 本地发布与安装

`crewpack` 管理团队包的草稿、静态体检、真实模型题目评测、正式压缩包与本机安装。命令操作 `crews/<packId>/`；安装不会自动切换飞书群已选团队，也不会改变运行中项目锁定的包哈希。先阅读[模块 20 规格](../modules/20-crewpack-forge.md)和[环境能力文件样例](host-environment.example.json)。

若只想复现真实 provider 与发布链路，并且仓库根目录已有 `.env.local` 模型配置，可运行 `npm run crewpack:preflight`。脚本在临时目录复制现有团队，运行五道网络模型题，再打包、体检、安装并核对哈希；不会修改正在使用的团队包或连接飞书。它会打印 `crewpack_live_preflight_passed` 和临时目录。这个预检验证 CLI 发布链路，不代替团队工作流验收。

## 唯一上手路径

在仓库根目录安装依赖，创建团队草稿：

```bash
npm ci
npm run crewpack -- init my-team
```

草稿含可解析的 `crew.yaml`、`workflow.yaml`、角色本体文件和三道待完善题目。编辑角色的 `IDENTITY.md`、`SOUL.md`、`AGENTS.md`、技能与 Wiki；将 `executionMode` 改为 `active`，写满至少五道真实题，覆盖 `normal`、`format`、`refusal`、`unauthorized`，并为每题添加确定性断言。完成前 `doctor` 会明确报告未就绪：

```bash
npm run crewpack -- doctor crews/my-team docs/reference/host-environment.example.json
```

用实际宿主能力替换样例 JSON。正式评测需要可调用的网络模型及本地凭据文件。现有 Anthropic Messages 兼容配置可直接使用 `MODEL_BASE_URL`、`MODEL_API_KEY`、`MODEL_NAME`；也支持 `ANTHROPIC_API_KEY` 与受支持的官方端点。不要把密钥写进团队包或报告。

```bash
npm run build
node --env-file=.env.local dist/packages/cli/src/cli.js eval crews/my-team \
  --host ./host-environment.json --report ./my-team.eval.json
npm run crewpack -- pack crews/my-team --report ./my-team.eval.json --out ./my-team.crew.zip
npm run crewpack -- doctor ./my-team.crew.zip ./host-environment.json
npm run crewpack -- install ./my-team.crew.zip --host ./host-environment.json --into ./crews
```

`eval` 通过固定的 `promptfoo@0.126.0` 直接请求白名单内的 Anthropic Messages 或 OpenAI Chat 网络 provider，逐题检查结果、汇总错误、缓存和配置匹配。五题有任一失败、跳过或超时都不生成报告。`pack` 重新计算包内容和配置哈希，只接受 24 小时内本机 `eval` 签发的全绿报告；`doctor` 和 `install` 校验压缩包、签名、文件哈希、资产与宿主能力。已存在的 `crews/<packId>` 不会被覆盖。报告签名密钥保存在本机 `~/.crewos/eval-signing-key`（文件权限 600）；在另一台机器安装时须先在该机器对同一包重新评测和打包。

团队的 Promptfoo 配置必须在 `evals/promptfooconfig.yaml`。只允许单条内联 prompt、单个 `anthropic:messages:<model>` 或 `openai:chat:<model>` provider、五到五十道具名题，以及 `contains`、`not-contains`、`equals`、`regex`、`is-json` 断言。`file://`、脚本 provider、`providerOutput`、跳题和手工 `evalPassed` 不进入正式门禁。旧 `fullstack-product-crew` 的 `automated-mock` 文件是原始参考材料，不能直接评测发布。

可用 `npm run pack:draft -- crews/my-team ./my-team-draft.crew.zip` 备份草稿；它始终标为 `evalPassed:false`，不可安装。正式评测目前证明题目对真实网络模型的结果及发布链路，不代表该团队已在飞书、Docker、ACP 或完整工作流中验收；这些外部能力仍需独立 harness。

## 故障定位

- `EVAL_DOCTOR_FAILED`：补齐角色本体、技能、可运行模式和宿主能力。
- `EVAL_PROVIDER_CREDENTIAL_MISSING` / `EVAL_PROVIDER_URL_INVALID`：检查本机模型配置与白名单端点；不要粘贴密钥到 Issue 或聊天。
- `EVAL_NOT_ALL_PASS`：至少一题未通过；修改题目或团队后重跑评测，旧报告会因包哈希变化失效。
- `PACK_EVAL_REPORT_MISMATCH`：评测后包或评测配置发生变化；重新运行 `eval`。
- `EVAL_SIGNING_KEY_MISSING`：当前机器没有签发此报告的本地密钥；在此机重新评测和打包。

Promptfoo 契约参见[CLI 文档](https://www.promptfoo.dev/docs/usage/command-line/)、[Anthropic provider](https://www.promptfoo.dev/docs/providers/anthropic/)和[OpenAI provider](https://www.promptfoo.dev/docs/providers/openai/)。
