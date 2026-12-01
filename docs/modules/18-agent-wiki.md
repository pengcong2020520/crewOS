# 18-agent-wiki · 角色专属知识库

状态：部分：角色私有 Wiki 文本已按角色加载到开发期模型会话；正式检索、编译、锁定块和来源审计未开始。

## Spec

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L4，里程碑 M3，目标源码 `memory/agent-wiki.ts`。
- **责任与外部契约**：按 agent scope 编译和检索 Wiki，保留人工锁定块；发现矛盾/过时页；不跨角色混用。
- **依赖边界**：仅依赖协议层和已验收的上游模块；与飞书、模型、Docker 等外部系统的交互必须通过显式适配器。

## Plan / Tasks

1. 固定输入输出类型、失败语义和持久化字段，并补对应测试夹具。
2. 核实 memory-wiki 真实接口和编译时机；加入来源、版本与回滚。
3. 更新本页实测命令、环境和证据，再运行完整 `npm test` 回归。

第一片先加载原始团队包五角色的 `wiki/index.md`、`wiki/WIKI.md` 和概念页，按角色隔离检索并将命中片段注入对应角色会话；再补项目/协作层、版本历史和人工锁定块审计。参考[旧项目 Wiki 机制调研](../implementation/legacy-agent-handoff.md)。

当前实现一次性注入本角色所有 Wiki Markdown，不执行按问题检索、命中溯源或编译；因此不满足本模块 harness。

PR08 真实空工作区暴露了工具路径歧义：模型把母包的 `wiki/WIKI.md` 误读为可写 scratch 下的文件。正式节点的 `read_file` 应提供只读 `wiki` scope，`wiki_path` 只能取该项目锁定包当前角色 `loadRoleProfile` 已加载的相对路径；scratch 初始为空，与 Wiki 隔离。缺失 scratch 文件的回执须明确可修正用法，不能让模型连续猜路径直至工具失败上限。该修复只补精确读取，不代表 Wiki 检索、编译和来源审计完成。
Pi SDK 候选运行时不开放 `wiki` scope；它把当前角色的 Wiki 放入有大小上限的节点提示。共享 `RoleToolWorkspace` 的 scratch 缺失错误因此只说明 scratch 为空和上游输入的声明式读取，不应要求 Pi 调用不存在的 `read_file scope=wiki`。该路径仍须验证不同角色 Wiki 不混入。
轻量角色讨论还需读取当前项目的已批准选项及本角色 `readDirs` 或自身 `writeDirs` 授权的已发布产物，不能只用立项原文和旧聊天回答新决策，也不能把其他角色的产物或 scratch 混入模型上下文。

## Harness 验收

两个角色同名概念互不污染；人工锁定块编译后字节不变；矛盾报告可追溯来源。

增量回归：使用新建项目的空 scratch，先证明 `scratch/wiki/WIKI.md` 不存在；模型可用声明的 `wiki_path` 成功只读加载本角色 Wiki，再加载 Skill 并提交产物；其他角色的 Wiki 路径和任意路径均被拒，Wiki 不被复制进 scratch。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。
