# 20-crewpack-forge · 团队包与造队生态

状态：部分：`environmentContract` 静态 doctor、压缩包大小/路径/hash 预检、反空壳检查和白名单确定性草稿打包已实现并有测试；init/eval/install、正式发版门禁、跨环境真实验证与 CrewForge 尚未做。

## Spec

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L5，里程碑 M4，目标源码 `cli/ & studio/crew-forge.ts`。
- **责任与外部契约**：init/pack/doctor/eval/install 管理可复现包；反空壳与能力契约检查；任何微调经围栏和回归。
- **依赖边界**：仅依赖协议层和已验收的上游模块；与飞书、模型、Docker 等外部系统的交互必须通过显式适配器。

## Plan / Tasks

1. 固定输入输出类型、失败语义和持久化字段，并补对应测试夹具。
2. 做白名单打包、lock hash、异机环境预检、安装原子性与卸载；CrewForge 引导卡接管家 Bot。
3. 更新本页实测命令、环境和证据，再运行完整 `npm test` 回归。

PR09 的发布命令、报告哈希绑定、真实评测门禁和安装原子性按[发布闭环施工计划](../implementation/crewpack-release-plan.md)实施。`init` 的模板输出只是草稿，必须补齐角色本体并完成真实 provider 评测，才能使正式包 lock 的 `evalPassed` 为 true；CLI 不接受手工布尔开关跳过门禁。

已发布的 `0.2.0-mvp.1` 仍是 MVP 预发布。`doctor` 的 `crewosCompat: ">=0.1.0"` 应接受高于最低稳定版本的预发布号，同时继续拒绝低于最低版本的预发布号；这只修复环境契约版本比较，不代表 CrewForge 的正式安装门禁完成。

PR1 声明式契约修复：团队包解析阶段核对节点类型、角色运行时、validator 名称及其所需产物声明。`validatorConfig` 显式绑定澄清题、源码、测试下限、审计报告与文档，不允许 validator 在执行时依赖未声明文件或固定产物 ID。最终关口的 `releaseEvidence` 绑定源码、审计和文档证据。解析阶段验证这些引用存在且方向正确，`doctor` 对只供参考的旧包报告 `reference-only`，不得把缺失的 OpenClaw/ACP 宿主能力静默表示为可运行。标杆旧包保留本体原意，但补全其缺失的澄清题和研发产物声明；`docs/source/` 保持原文。

## Harness 验收

带私密 .sqlite/.env/scratch 的包导出不含敏感文件；损坏 hash 安装拒绝；缺模型/工具 doctor 明确报错；5 道黄金题实跑全绿。

本轮新增：缺少 validator 所绑定产物、未知 validator、关口引用未定义节点或缺证据均在执行前拒绝；参考包即使环境能力满足也不会被 doctor 标为 ready。现有 MVP 包和离线 harness 包仍可加载。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。
