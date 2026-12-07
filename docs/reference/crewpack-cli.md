# CrewPack 本地发布与安装

`crewpack` 管理团队包的草稿、静态体检、团队包感知评测、正式压缩包与本机安装。命令操作 `crews/<packId>/`；安装不会自动切换飞书群已选团队，也不会改变运行中项目锁定的包哈希。先阅读[模块 20 规格](../modules/20-crewpack-forge.md)和[环境能力文件样例](host-environment.example.json)。

若只想检查网关连通性，并且本机已具备可访问的 Bifrost 与出口账本配置，可运行 `npm run crewpack:preflight`。它通过 `eval` lease 运行五道网络模型题，打印 `crewpack_connectivity_preflight_passed`，**不生成签名报告，也不能解锁正式打包**。`npm run crewpack:acceptance` 则在临时目录复制现有五角色团队，运行包感知题目、打包、体检与安装；不会修改常驻团队或连接飞书。历史[实测范围](../archive/acceptance/2026-11-30-crewpack-pack-aware-eval.md)不等于本轮网关现场验收。

## 唯一上手路径

在仓库根目录安装依赖，创建团队草稿：

```bash
npm ci
npm run crewpack -- init my-team
```

草稿含声明 `runtime: pi` 的可解析 `crew.yaml`、`workflow.yaml`、角色本体文件、固定的团队包评测 prompt 和三道待完善题目。编辑角色的 `IDENTITY.md`、`SOUL.md`、`AGENTS.md`、技能与 Wiki；将 `executionMode` 改为 `active`。在 `evals/promptfooconfig.yaml` 写满至少五道具体场景，`metadata.nodeId` 必须覆盖每个可达的 `task` / `review` 节点，并覆盖 `normal`、`format`、`refusal`、`unauthorized` 四类；每题添加确定性断言。保留 `init` 生成的固定 prompt，不要在题目中写模板语法。完成前 `doctor` 会明确报告未就绪：

```bash
npm run crewpack -- doctor crews/my-team docs/reference/host-environment.example.json
```

`doctor` 的 `evaluation` 项会离线解析评测配置，检查 provider 与输出上限、题目结构、场景类别、可达节点覆盖和固定包感知 prompt；不使用真实模型密钥，也不发送模型请求。`ready` 只有资产、执行、评测配置和宿主能力四项均通过才为真。飞书多行粘贴可能改变 YAML 缩进；管理员逐文件编辑后必须以 `doctor` 和完整 SHA 复核。单行 JSON 是有效 YAML，可作为临时输入格式。

用实际宿主能力替换样例 JSON，并在 `runtimeCapabilities` 列出 `pi`。正式评测需让 CLI 父进程连通私有 Bifrost 与出口账本，并设置 `CREWOS_PI_GATEWAY_URL`、`CREWOS_PI_LEDGER_URL`、`BIFROST_SETUP_TOKEN`、`CREWOS_EGRESS_ADMIN_TOKEN`；真实供应商密钥仅保存在出口记账件。评测子进程只获得本机回环适配器令牌，不读取 `MODEL_API_KEY`。当前正式网关评测仅支持包中单个 `anthropic:messages:MODEL_NAME` provider 和锁定模型 `gpt-6-luna`。

```bash
npm run build
node --env-file=.env.local dist/packages/cli/src/cli.js eval crews/my-team \
  --host ./host-environment.json --report ./my-team.eval.json --max-cost-usd 5 \
  --diagnostics ./my-team.eval-failure.json
npm run crewpack -- pack crews/my-team --report ./my-team.eval.json --out ./my-team.crew.zip --host ./host-environment.json
npm run crewpack -- doctor ./my-team.crew.zip ./host-environment.json
npm run crewpack -- install ./my-team.crew.zip --host ./host-environment.json --into ./crews
```

`--max-cost-usd` 给本次 CLI 评测设置不超过 $10 的 lease 总预算；省略时默认 $5。`--host` 的 `runtimeCapabilities` 必须列出团队声明的 `pi`；当前 Pi 默认包打包时也须带实际宿主能力文件。此文件只是 CLI 的静态宿主清单，不能证明常驻服务已配置外部适配器；业务服务还会按实际路由能力重新核验。

`eval` 先离线加载角色本体、技能与 Wiki，遍历可达节点和成功路径；再把每题绑定到对应节点上下文，使用固定的 `promptfoo@0.126.0` 逐次请求本机回环适配器。适配器通过 Bifrost Responses 与出口账本使用一个 `eval` lease；子进程和 SDK 的重试不能超过 lease 的题数、请求体及输出上限。任一节点缺题、题目失败、跳过、超时或出口费用回执不完整都不生成报告。签名报告记录包与配置哈希、逐题类别、外发次数、lease ID 和每次供应商费用回执摘要。`pack` 重新计算这些证据，只接受 24 小时内本机 `eval` 签发的全绿报告；`doctor` 和 `install` 校验压缩包、签名、文件哈希、资产与宿主能力。已存在的 `crews/<packId>` 不会被覆盖。签名密钥保存在本机 `~/.crewos/eval-signing-key`（文件权限 600）；在另一台机器安装时须重新评测和打包。

`--diagnostics` 可选，仅在模型执行或结果校验失败时以独占创建写入权限为 600 的本地诊断 JSON：零基题索引、一基题序号、题目描述 SHA、断言匹配、输出长度/结构线索和 SHA、请求围栏观察到的外发尝试数。失败原因是静态错误码。静态体检在调用模型前失败时没有该文件。它不含完整模型回答或提示上下文，不签名，也不能交给 `/forge trial` 当作正式报告。路径须与正式报告不同且位于团队包目录之外。

CrewForge 管家生成的多角色包也使用此评测器。生成时的 `evals/promptfooconfig.yaml` 是依据提案写出的**候选题**；维护者须检查问题、分类、逐节点覆盖和断言，再把报告输出到本机 `data/forge-reports/<文件名>.json`，由同一造队会话用 `/forge trial <会话号> <文件名>.json` 导入。报告必须由此机真实网络模型评测签发；群消息不能上传分数、密钥或任意路径。

团队的 Promptfoo 配置必须在 `evals/promptfooconfig.yaml`。正式网关评测只接受 `init` 生成的固定 prompt、单个 `anthropic:messages:gpt-6-luna` provider、五到五十道具名题，以及 `contains`、`not-contains`、`equals`、`regex`、`is-json` 断言；`is-json` 只检查语法，不接受外部 schema 值。每题的 `vars.question` 至少 20 字符，`metadata.nodeId` 指向当前工作流节点；系统注入 `packContext`，不能由题目覆盖。配置与角色资料中的 Nunjucks 模板语法被拒绝；Promptfoo 子进程仅获得必要运行环境和本机回环令牌，并禁用环境变量模板。配置任意字段中的 `file://` 或脚本引用（包括 `vars` 和断言）、`providerOutput`、跳题和手工 `evalPassed` 不进入正式门禁。旧 `fullstack-product-crew` 的 `automated-mock` 文件是原始参考材料，不能直接评测发布。

可用 `npm run pack:draft -- crews/my-team ./my-team-draft.crew.zip` 备份草稿；它始终标为 `evalPassed:false`，不可安装。正式报告和 CLI 返回的 `evaluationScope` 为 `pack-declared-model-cases-and-offline-ontology-workflow-graph`。`evalPassed:true` 仅表示团队包**自行声明的模型场景题**通过，且本体加载和工作流图离线检查通过；不证明模型实际遵循所有技能规则，也不代表在飞书、Docker 或完整工作流中端到端验收。这些外部能力仍需独立 harness。

## 外部评测桥接（`eval-trace` 零耦合集成）

`crewpack` 提供三个独立子命令，以纯文件与单行 JSON-Lines 协议对接外部 `eval-trace` 仓库，不引入跨仓代码依赖，也不共享 SQLite 文件：

```bash
# 1. 只读投影 CrewPack 为 eval-trace Agent Pack（支持 --role 单角色直出或完整多角色工作流）
npm run crewpack -- export-eval-bundle crews/mvp-fullstack-crew /tmp/crew-v1 --role coordinator
npm run crewpack -- export-eval-bundle crews/mvp-fullstack-crew /tmp/crew-full

# 2. 只读导出脱敏后的失败/打回考题候选集（.jsonl）
npm run crewpack -- export-eval-candidates ./data/crewos.db /tmp/candidates.jsonl --limit 50

# 3. 作为 eval-trace 的 EXTERNAL_AGENT_CMD 执行单步（须直接调用编译产物，避免 npm 输出污染 stdout）
npm run build
EXTERNAL_AGENT_CMD="node $PWD/dist/packages/cli/src/cli.js eval-bridge --mode harness" \
  node /path/to/eval-trace/app/scripts/eval-pack-upgrade.mjs \
    --baseline-dir /tmp/crew-v1 --candidate-dir /tmp/crew-v2 \
    --dataset /tmp/cases.json --provider external --repeat 1 --output /tmp/upgrade.json
```

- `export-eval-bundle <packDir> <outDir> [--role <roleId>]`：生成 `agent.json`、`role.md` 与 `skills/<skillId>/SKILL.md`，并在 `agent.json.metadata` 记录 `packId`、`packVersion` 与源包 SHA-256，绝不修改源团队包。
- `eval-bridge [--pack-dir <dir>] [--mode harness|live]`：从 `stdin` 读取 1 行 JSON、在临时隔离目录执行、向 `stdout` 输出严格 1 行 JSON。`--mode harness` 为离线 `$0` 确定性模式；`--mode live` 读取三元组（`MODEL_BASE_URL`、`MODEL_API_KEY`、`MODEL_NAME`，支持本机 Ollama `http://127.0.0.1:11434/v1`）执行真实 OpenAI 兼容请求。
- `export-eval-candidates <dbPath> <outJsonl> [--limit <n>]`：以只读方式打开 SQLite 数据库，剥离凭据、Token 与飞书/个人 ID 后写出 `eval-trace` 兼容 `.jsonl`。

完整跨仓升级门禁配方、协议字段与脱敏范围见 [eval-trace 零耦合桥接设计](../implementation/eval-trace-bridge.md)。

## 故障定位

- `EVAL_DOCTOR_FAILED`：补齐角色本体、技能、可运行模式和宿主能力。
- `PI_GATEWAY_CONFIG_MISSING` / `PI_LEDGER_UNAVAILABLE`：检查网关与账本私有地址、各自令牌及健康状态；不要粘贴密钥到 Issue 或聊天。
- `EVAL_NOT_ALL_PASS`：至少一题未通过；修改题目或团队后重跑评测，旧报告会因包哈希变化失效。
- `EVAL_PACK_NODE_COVERAGE_MISSING` / `PACK_HARNESS_*`：补齐每个执行节点的题目或修复本体、技能、Wiki 与工作流图。
- `EVAL_TEMPLATE_FORBIDDEN`：删除配置中的 Nunjucks 表达式；正式评测使用固定 prompt 和系统注入的 `packContext`。
- `PACK_EVAL_REPORT_MISMATCH`：评测后包或评测配置发生变化；重新运行 `eval`。
- `EVAL_SIGNING_KEY_MISSING`：当前机器没有签发此报告的本地密钥；在此机重新评测和打包。
- `EVAL_REPORT_REQUEST_EVIDENCE_REQUIRED`：旧版签名报告缺少模型外发次数证据；对当前团队包重新运行真实 `eval`，不能给旧报告补字段或重新签名。

Promptfoo 契约参见[CLI 文档](https://www.promptfoo.dev/docs/usage/command-line/)、[Anthropic provider](https://www.promptfoo.dev/docs/providers/anthropic/)和[OpenAI provider](https://www.promptfoo.dev/docs/providers/openai/)。
