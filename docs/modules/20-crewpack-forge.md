# 20-crewpack-forge · 团队包与造队生态

状态：部分：`init → doctor → eval → pack → install` 本机路径已实现，五题真实网络 provider 与正式包安装见[预检记录](../archive/acceptance/2026-11-30-crewpack-real-provider-eval.md)；跨机器签名信任、CrewForge 引导、卸载和团队工作流端到端评测未做。

## Spec

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L5，里程碑 M4，目标源码 `cli/ & studio/crew-forge.ts`。
- **责任与外部契约**：init/pack/doctor/eval/install 管理可复现包；反空壳与能力契约检查；任何微调经围栏和回归。
- **依赖边界**：仅依赖协议层和已验收的上游模块；与飞书、模型、Docker 等外部系统的交互必须通过显式适配器。

## Plan / Tasks

1. 固定输入输出类型、失败语义和持久化字段，并补对应测试夹具。
2. 做白名单打包、lock hash、异机环境预检、安装原子性与卸载；CrewForge 引导卡接管家 Bot。
3. 更新本页实测命令、环境和证据，再运行完整 `npm test` 回归。

发布命令、报告哈希绑定、真实评测门禁和安装原子性见[发布闭环施工计划](../implementation/crewpack-release-plan.md)与[CrewPack CLI 指南](../reference/crewpack-cli.md)。`init` 的模板输出只是草稿，必须补齐角色本体并完成真实 provider 评测，才能使正式包 lock 的 `evalPassed` 为 true；CLI 不接受手工布尔开关跳过门禁。

固定 `promptfoo@0.126.0`：CLI 使用 `eval -c <config> -o <json> --no-cache --no-share --safe-mode`；以该版本的 `OutputFile.results.version=3`、`results.results[]` 与 `results.stats` 校验逐题结果，不能只凭进程退出码。发布配置只允许单条内联 prompt、一个经白名单验证的 `anthropic:messages:<model>` 或 `openai:chat:<model>` 网络 provider、至少五道带断言且覆盖 normal/format/refusal/unauthorized 的原子用例；拒绝 `providerOutput`、skip、mock、`file://`/`exec:` provider 和无凭据运行。Anthropic 兼容端点可通过现有 `MODEL_BASE_URL/MODEL_API_KEY/MODEL_NAME` 注入 Promptfoo 子进程；指向 `opencode.ai` 时由 CLI 加入当前 CrewOS 所需的非密钥会话请求头。配置本身不可含明文密钥，结果报告只保存脱敏统计与包内容哈希。旧标杆包的 `automated-mock` 配置仍是原始参考资产，不得用于正式评测。

已发布的 `0.2.0-mvp.1` 仍是 MVP 预发布。`doctor` 的 `crewosCompat: ">=0.1.0"` 应接受高于最低稳定版本的预发布号，同时继续拒绝低于最低版本的预发布号；这只修复环境契约版本比较，不代表 CrewForge 的正式安装门禁完成。

PR1 声明式契约修复：团队包解析阶段核对节点类型、角色运行时、validator 名称及其所需产物声明。`validatorConfig` 显式绑定澄清题、源码、测试下限、审计报告与文档，不允许 validator 在执行时依赖未声明文件或固定产物 ID。最终关口的 `releaseEvidence` 绑定源码、审计和文档证据。解析阶段验证这些引用存在且方向正确，`doctor` 对只供参考的旧包报告 `reference-only`，不得把缺失的 OpenClaw/ACP 宿主能力静默表示为可运行。标杆旧包保留本体原意，但补全其缺失的澄清题和研发产物声明；`docs/source/` 保持原文。

## Harness 验收

带私密 .sqlite/.env/scratch 的包导出不含敏感文件；损坏 hash 安装拒绝；缺模型/工具 doctor 明确报错；五道真实 provider 题实跑全绿，结果绑定包哈希。离线签名夹具只验证打包/安装完整性，不充当真实模型验收。

本轮新增：缺少 validator 所绑定产物、未知 validator、关口引用未定义节点或缺证据均在执行前拒绝；参考包即使环境能力满足也不会被 doctor 标为 ready。现有 MVP 包和离线 harness 包仍可加载。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。
