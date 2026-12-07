# 16-board-and-surgery · 公共事实黑板与局部修订

状态：部分（轻量共享事实板已实现；画板批注与局部修订未开始）。

## Spec

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L4，里程碑 M2，目标源码 `memory/board-and-surgery.ts`。
- **责任与外部契约**：项目决议和来源账本只读给角色；选中批注仅修目标章节，其余章节 hash 保持。
- **依赖边界**：仅依赖协议层和已验收的上游模块；与飞书、模型、Docker 等外部系统的交互必须通过显式适配器。

## Plan / Tasks

1. 固定输入输出类型、失败语义和持久化字段，并补对应测试夹具。
2. 定义锚点版本与冲突处理；每次修改记录来源和前后 diff。
3. 更新本页实测命令、环境和证据，再运行完整 `npm test` 回归。

## Harness 验收

修改单章节后其余章节 SHA256 不变；无效锚点不误改；未采纳评论不进入产物。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。

## 轻量共享事实板（PR-2，2026-12-07）

本模块先落地只读的 `SharedFactBoard`（`apps/server/src/agents/shared-fact-board.ts`），画板批注与章节局部修订仍待实现。事实板按项目原子写入 `workspace/<projectId>/context/board.json`，大小上限 24 KB，字段包括：

- `approvedDecisions`：负责人已批准关口与选项，带账本 `seq`；
- `sourceIndex`：已就绪附件的 `sourceId`、文件名、SHA-256 与短摘要；
- `activeDefects`：最近审计未关闭的 P0/P1 缺陷，审计通过或复审放行后清空；
- `artifactManifest`：已发布产物 ID、路径、版本、SHA-256 与字节数；
- `blackBoxProbe`：最近一次预审计黑盒验收的裁决、失败必选项与请求级观测。

写入使用同目录临时文件加 rename，读取拒绝符号链接、非普通文件、超限与 schema/项目不匹配。`external-role-context.ts` 在 Pi 与 Codex 两个运行时共用的上下文构建路径中读取并按角色读写目录裁剪事实板，确认真实状态索引不会扩大工具或目录权限。

离线 harness：`test/codex-prod-and-fact-board.test.ts` 验证决定、来源、P0/P1 缺陷与产物清单同时注入 Pi/Codex 提示；缺文件、符号链接或超大输入 fail-closed。真实画板批注、局部修订和第二轮冲突合并仍未开始。
