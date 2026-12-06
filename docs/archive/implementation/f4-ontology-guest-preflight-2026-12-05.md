# F4 guest 候选目录预检 · 2026-12-05

预检时段约为北京时间 08:27–08:29。对象是 PR #89 在 `fc688f57d319ff1ef26ef8a6763e51ffe6bd4005` 时的 `mvp-fullstack-ontology-crew@0.2.8`；本页入 PR 的文档提交会改变 PR head，但不改变候选包的两个内容哈希。guest 是运行中的 Lima `crewos-resident`，业务服务 UID501。此轮没有切换群默认包、读写活 SQLite、运行模型、发送飞书消息、创建项目或重启服务。

## 新目录暂存与不变量

预检前，guest 的 `/Users/cleverless/Documents/ChatGPT/crewOS/crews/mvp-fullstack-ontology-crew` 不存在，父目录由 UID501 持有。Mac PR 源目录有 **47 个**普通文件、无符号链接；先复制到 guest `crews/` 下新建的隐藏临时目录，使用 guest 自身编译版的 `collectPackFiles`、`packContentHash` 与 `hashPack` 核对，随后以 Linux `renameat2(RENAME_NOREPLACE)` 原子改名到全新 Pack ID 路径并删除空临时目录。不可覆盖旧目录；若目标并发出现，改名会失败。改名前后结果一致：

| 锁定口径 | Mac PR 源 | guest 临时目录 | guest 新正式路径 |
| --- | --- | --- | --- |
| 允许入包文件数 | 47 | 47 | 47 |
| `packContentHash`，签名报告/允许文件 | `00afe2939f16c858e5a97eab8d5abea8e2be02507042649625983a6a26f820d3` | 相同 | 相同 |
| `hashPack`，完整目录运行时锁定 | `33a9c2bccf95a0c86c994e2ab120ec7fde121f376ba749be3d436ea3607fbe05` | 相同 | 相同 |

新目录为 `755`、`crew.yaml` 与角色文件为 `644`，属 UID501。旧正式包和已有项目目录均未被覆盖。新目录仅是候选本体文件，尚无活库注册、群路由或正式发布动作。

## guest 实际宿主静态体检

业务服务从工作目录 `/home/cleverless.guest/crewos` 读取 `CREWOS_HOST_ENVIRONMENT_FILE="data/host-environment.json"`；该工作目录符号链接解析到上述 guest ext4 仓库根。实际宿主清单 SHA-256 是 `4a5248bd3a76adacba72b38e7ffe3471bcfadc19005269e17c8b0661c838a200`，声明 CrewOS `0.2.0-mvp.1`、默认模型 `tool_use/structured_output`、`docker_no_network/feishu_docx` 和 `py-node-calc`，未声明额外运行时。未输出清单以外的凭据或环境变量。

以 guest 正在使用的 Node `24.22.3` 和该宿主清单运行 `dist/packages/cli/src/cli.js doctor crews/mvp-fullstack-ontology-crew data/host-environment.json`，结果 `assets.ok=true`、`execution.ok=true`、`evaluation.ok=true`、`environment.ok=true`、`ready=true`，四项 `issues=[]`。这是静态文件和声明能力检查，不会调用模型，也不证明真实 Docker/Docx 工具产物。

`PackRuntimeRegistry.forPackId` 会在给定 repoRoot 下写快照和 SQLite，故没有指向活库调用。只在 guest `/tmp` 建立一次性独立 repoRoot，把刚暂存的候选目录复制进去，并用独立 SQLite、真实 guest 宿主清单和内置 `messages-tool-use` 执行 `forPackId`；返回 `mvp-fullstack-ontology-crew@0.2.8`、运行时哈希 `33a9…be05`，独立库登记 `status=canary` 且哈希一致。独立库、快照和临时目录执行后删除；这只证明 guest 编译版注册表可加载该目录，不代表活服务已注册或为群选用。

## 被测代码指纹与现场缺口

业务 unit 预检前后均为 `active/running`、PID `523208`。guest `dist/` 的 212 个文件按相对路径、NUL、文件字节、NUL 排序串接后的 SHA-256 前后同为 `0412e531cfbb3f051309591201c8d536b93aeb182cdf6d7cef1988d89e3806b9`。guest 无 `.git` 元数据，因此不能由该目录直接给出 Git commit SHA；服务实际加载的编译文件和 PR 编译基线须分别核对。

就 `dist/apps` 与 `dist/packages` 而言，guest 为 123 文件、指纹 `0f4fbd3fc1d6050c917739104d7d08ef48effe63775ab73dc06c44f9a0ffb108`；本 PR 本机构建为 124 文件、指纹 `d2d1acf0d08b88a5f4e288180feab49aee9fe2e628b96ebe02c94468a6b0b765`。guest 缺 `apps/server/src/eval/functional-baseline.js`，并且 `agents/external-role-context.js`、`agents/model-tool-executor.js`、`engine/workflow.js` 与 PR 文件 SHA 不同；`feishu-dev.js`、`pack-runtime-registry.js`、`crew.js`、`cli.js` 四个关键文件逐字节 SHA 与 PR 本机构建相同。故本轮 guest 预检不能等同于在 PR 完整代码上完成真实工作流；协调者须在 F2、F3 结束后核对并记录现场被测代码 SHA，再决定是否开始[单项目 Case S01](../../implementation/f4-ontology-site-case.md)。
