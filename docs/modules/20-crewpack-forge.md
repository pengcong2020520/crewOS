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

本轮 CD 预发布采用 `0.1.1-mvp.1` 版本。`doctor` 的 `crewosCompat: ">=0.1.0"` 应接受高于最低稳定版本的预发布号，同时继续拒绝低于最低版本的预发布号；这只修复环境契约版本比较，不代表 CrewForge 的正式安装门禁完成。

## Harness 验收

带私密 .sqlite/.env/scratch 的包导出不含敏感文件；损坏 hash 安装拒绝；缺模型/工具 doctor 明确报错；5 道黄金题实跑全绿。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。
