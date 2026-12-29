# CrewOS ↔ eval-trace 零耦合 CLI 桥接设计

> **适用对象**：需要对比两个 CrewPack 版本质量/时延/成本、或把线上打回/失败样例沉淀为外部评测集的团队包维护者。  
> **物理隔离原则**：`crewOS` 与 `eval-trace` 之间 **零代码导入、零共享 SQLite 文件**，仅通过只读文件投影与 JSON-Lines `stdin → stdout` 协议通信。

## 架构与数据流

```mermaid
flowchart LR
  Pack["crews/<packId> (只读)"] -->|crewpack export-eval-bundle| Bundle["eval-trace Agent Pack (agent.json + role.md + skills/)"]
  DB["CrewOS SQLite DB (readOnly)"] -->|crewpack export-eval-candidates| Jsonl["脱敏候选集 (.jsonl)"]
  Bundle --> EvalTrace["eval-trace (eval:pack-upgrade / eval:compare)"]
  Jsonl -->|复核业务规则| EvalTrace
  EvalTrace -->|EXTERNAL_AGENT_CMD (1 行 JSON stdin)| Bridge["crewpack eval-bridge (--mode harness|live)"]
  Bridge -->|1 行 JSON stdout| EvalTrace
```

上图说明三个 CLI 子命令的职责切分：投影与数据集导出均以只读方式读取 CrewOS 资产或 SQLite 数据库；执行桥接由 `eval-trace` 的 `external-adapter` 以子进程逐步骤调用，在独立临时目录中完成单轮执行并清理现场。

## 三个子命令契约

### 1. `crewpack export-eval-bundle <packDir> <outDir> [--role <roleId>]`

将任意合法 CrewPack 只读投影为 `eval-trace` 声明式 Agent Pack（满足 `catalogue.mjs` v2.0 校验）：

- **输出文件**：`agent.json`、`role.md`、`skills/<skillId>/SKILL.md`（全部为独立普通文件，无符号链接，单文件不超过 256 KiB）。
- **单角色模式**（`--role <roleId>`）：生成 1 步直出工作流（`confirm: false`、`writes: ["outputs"]`、`checks: ["file-exists", "format"]`），并将该角色的全部技能标记为 `required: true`。
- **完整多角色工作流模式**（不传 `--role`）：沿 `workflow.yaml` 成功路径提取 `1..10` 个可执行节点（`task` / `review`），自动将下划线节点 ID 规范化为连字符（匹配 `eval-trace` `/^[a-z][a-z0-9-]{0,63}$/` 约束），将紧随其后的非末步 `human_gate` 映射为 `confirm: true`，末步写入 `outputs`。
- **不可变溯源**：`agent.json` 的 `metadata` 记录源 `packId`、`packVersion`、`packSha256`（由 `collectPackFiles` + `packContentHash` 计算）、模式与步骤映射；绝不修改源 `<packDir>`，且拒绝将 `<outDir>` 设在源包目录内。

### 2. `crewpack eval-bridge [--pack-dir <dir>] [--mode harness|live]`

实现 `eval-trace` 的 `EXTERNAL_AGENT_CMD` JSON-Lines 协议：

- **输入**：从 `stdin` 读取单行 JSON（上限 1 MiB）：`{ prompt, step, stepConfig, revision, attachments, agent, ownerId, threadId, taskId }`。
- **隔离**：每轮在系统临时目录创建独立 `crewos-eval-bridge-*` 工作目录并在结束时强制清理；不写入仓库目录、不修改只读附件。
- **模式**：
  - `--mode harness`（默认，离线 `$0` 确定性模式）：`clarify_scope` / `clarify-scope` 调用 CrewOS `LocalHarnessExecutor`，其余步骤走确定性角色执行器；返回 `text`、`tools`（`skill_read` + `write_file`）、`usage`（`estimatedCost: 0, currency: "USD", source: "external-agent"`）与 `telemetry`（`model: "crewos-local-harness"`）。离线模式仅用于协议与回归契约验证，不等同真实模型质量验收。
  - `--mode live`：读取解耦三元组 `MODEL_BASE_URL`、`MODEL_API_KEY`（本机回环地址如 Ollama `http://127.0.0.1:11434/v1` 可省略）、`MODEL_NAME`（及可选 `MODEL_WIRE_API=chat_completions|responses`、`MODEL_INPUT_COST_PER_MILLION`、`MODEL_OUTPUT_COST_PER_MILLION`），请求真实 OpenAI 兼容接口并返回 `{ text, tools, usage, telemetry: { ttftMs, elapsedMs, model } }`；输出与错误信息均做密钥脱敏，不泄露 `MODEL_API_KEY`。
- **输出**：向 `stdout` 写入 **严格单行** JSON 并以退出码 `0` 结束；异常仅向 `stderr` 输出静态错误码并返回非零退出码。

### 3. `crewpack export-eval-candidates <dbPath> <outJsonl> [--limit <n>]`

以 SQLite `readOnly: true` 模式读取 `eval_candidates`（容量未满时补充失败或关口打回的 `projects` 摘要），脱敏后导出 `eval-trace` 兼容 JSONL：

- **只读保障**：使用 Node 24 `DatabaseSync(dbPath, { readOnly: true })`，不执行任何建表、迁移或写入操作，不改变原库内容。
- **脱敏规则**：剥离 Bearer/Basic 令牌、常见 API Key（`sk-*`、`ghp_*`、`AIza*` 等）、键值对凭据（`api_key`/`token`/`password`/`secret`）、私钥块、飞书 ID（`ou_*`/`on_*`/`oc_*`/`om_*`/`cli_*`）、邮箱、手机号与身份证号。

## 候选集复核

**团队包维护者先检查判分依据。** 每行的 `source` 为 `crewos-candidate`。`metadata` 保存来源团队的 `packId`、`packVersion`、`nodeId`、`roleId`、脱敏原因 `reason` 和规则状态 `ruleStatus`。错答摘录只在导出时核对，不复制到题面或元数据。

| `metadata.ruleStatus` | 如何使用 |
| --- | --- |
| `needs_manual_rule` | 仅待人工补充业务规则。只有理由、项目故障摘要、证据不全、单位不一致、出现歧义或涉及敏感信息时，先隔离这行。在独立副本补齐可验证的业务条件，用正反答案复核后再纳入评测。 |
| `explicit_correction` | 仅适用于能互相印证的人工打回。原需求明确给出上限，旧稿包含相同单位的错值，反馈明确要求从该错值改成需求值。复核后可做这条具体规则的离线回归。 |

例如，合成题要求每批最多 `500 files`，错稿为 `100 files`，反馈为 `Incorrect limit. Replace 100 with 500 files.`。原有完成状态、Markdown 结构和长度检查继续生效。正文须明确给出正确上限，正文或回复混入原错值、其他冲突上限或否定更正时不能通过。自动识别只覆盖限定的中英文句式、正整数和单位，不能证明全文业务正确。

**Eval Trace 接入维护者**应在数据归一化及执行前检查来源和规则状态。对 CrewOS 候选，只有状态明确且 `l1Assertions.checks` 中确有正文 `regexInclude` 和全输出 `regexExclude` 业务约束时才进入离线评分。缺少状态的旧导出与待补规则行单列，排除在运行、通过率及发布判定之外。保留来源与规则状态供报告复核，不能据此授予人工审核或付费运行资格。

部分读取器会丢弃 `metadata`。待补规则行因此还带有 `requires-business-rule` 检查，阻止任何非空正文仅凭排版通过。看到这项拦截应返回人工复核，不计为模型答错。补好真实约束后再移除拦截。

## 跨仓库运行 `eval:pack-upgrade` 实操步骤

以下命令演示在不产生云端费用的前提下，用 `eval-trace` 对比两个 CrewPack 版本（`v1` 与 `v2`）：

### 前置条件

1. 已构建 CrewOS：`npm ci && npm run build`（产物位于 `<crewOS>/dist/packages/cli/src/cli.js`）。
2. 本地已有独立签出的 `eval-trace` 仓库（下文记作 `<eval-trace>`）。

### 步骤 1：导出两个待对比版本的 Agent Pack

```bash
# 导出基线包（单角色示例：coordinator）
node dist/packages/cli/src/cli.js export-eval-bundle \
  crews/mvp-fullstack-crew /tmp/crew-v1 --role coordinator

# 导出候选包（例如修改角色本体或版本后的副本）
node dist/packages/cli/src/cli.js export-eval-bundle \
  /path/to/mvp-fullstack-crew-v2 /tmp/crew-v2 --role coordinator
```

### 步骤 2：准备数据集（可从 CrewOS 历史库导出或手工编写）

```bash
# 从隔离副本导出，按上文复核候选，原始 JSONL 留在本地
node dist/packages/cli/src/cli.js export-eval-candidates \
  /path/to/isolated.sqlite /tmp/candidates.jsonl --limit 20

# 只将复核过的明确更正行转换为 eval:pack-upgrade 所需的 JSON 数组
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const rows = readFileSync('/tmp/candidates.jsonl', 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const cases = rows.filter(row => row.source === 'crewos-candidate'
  && row.metadata?.ruleStatus === 'explicit_correction'
  && row.l1Assertions?.checks?.some(c => c.type === 'regexInclude' && c.target === 'document')
  && row.l1Assertions.checks.some(c => c.type === 'regexExclude' && c.target === 'all')
  && !row.l1Assertions.checks.some(c => c.id === 'requires-business-rule'));
console.log('待复核', rows.length - cases.length, '可供离线检查', cases.length);
if (!cases.length) throw new Error('请先补充业务规则');
writeFileSync('/tmp/cases.json', JSON.stringify(cases, null, 2) + '\n', { mode: 0o600 });
JS
```

### 步骤 3：通过 `EXTERNAL_AGENT_CMD` 运行 `eval-trace` 门禁

离线协议/契约冒烟（`$0`）：

```bash
cd <eval-trace>
EXTERNAL_AGENT_CMD="node <crewOS>/dist/packages/cli/src/cli.js eval-bridge --mode harness" \
  npm run eval:pack-upgrade -- \
    --baseline-dir /tmp/crew-v1 \
    --candidate-dir /tmp/crew-v2 \
    --dataset /tmp/cases.json \
    --provider external \
    --repeat 1 \
    --output /tmp/pack-upgrade-report.json
```

本机 Ollama 真实模型评测（`$0` 云端费用，需先启动本机 Ollama 并拉取模型）：

```bash
cd <eval-trace>
MODEL_BASE_URL=http://127.0.0.1:11434/v1 \
MODEL_NAME=qwen3:8b-local \
EXTERNAL_AGENT_CMD="node <crewOS>/dist/packages/cli/src/cli.js eval-bridge --mode live" \
  npm run eval:pack-upgrade -- \
    --baseline-dir /tmp/crew-v1 \
    --candidate-dir /tmp/crew-v2 \
    --dataset /tmp/cases.json \
    --provider external \
    --repeat 1 \
    --output /tmp/pack-upgrade-live-report.json
```

> **提示**：不要将 `EXTERNAL_AGENT_CMD` 设为 `npm run crewpack -- eval-bridge`，因为 `npm run` 会向 `stdout` 打印构建日志，破坏单行 JSON-Lines 契约；务必直接调用编译后的 `node <crewOS>/dist/packages/cli/src/cli.js eval-bridge`。

### 步骤 4：检查门禁输出

`eval:pack-upgrade` 会在 `--output` 同路径下生成 JSON 与同名 `.md` 报告，包含 `gate.passed`、`pareto.available`、`L1` 通过率、`pass^k`、`p95LatencyMs` 与 `costPerValid`。任一维度退化时进程返回非零退出码。
