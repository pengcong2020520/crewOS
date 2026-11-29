# 04-openclaw-bridge · OpenClaw 角色调度

状态：未开始；LocalHarnessExecutor 仅离线替身。

## Spec

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L3，里程碑 M1，目标源码 `runtime/openclaw-bridge.ts`。
- **责任与外部契约**：通过真实 Gateway 协议运行角色节点，传递锁定包版本、隔离空间、远端幂等键和取消信号；失败明确返回。
- **依赖边界**：仅依赖协议层和已验收的上游模块；与飞书、模型、Docker 等外部系统的交互必须通过显式适配器。

## Plan / Tasks

1. 固定输入输出类型、失败语义和持久化字段，并补对应测试夹具。
2. 核实实际 SDK v4 接口；实现适配层和超时/取消；不得退化为本地模板。
3. 更新本页实测命令、环境和证据，再运行完整 `npm test` 回归。

开发期已接入 Anthropic 兼容 Messages API 的直接角色会话适配器，验证真实角色身份提示和用量；声明 Skill 只作为提示文本，没有工具调用。该适配器不替代本模块最终要求的 OpenClaw Gateway 协议验收。映射见[旧项目调研](../implementation/legacy-agent-handoff.md)。

## Harness 验收

五角色逐一握手；同节点重试不双写；取消在限定时间生效；角色错误和 token 用量可追踪。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。
