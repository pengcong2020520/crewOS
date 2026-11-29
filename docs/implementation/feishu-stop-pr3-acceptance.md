# PR #6 飞书急停回执复盘（2026-11-29）

## 真实观察

22:55（北京时间），测试项目 `4cbba074…` 在 `clarify_scope` 模型生成期间收到负责人 `/stop`。飞书话题先出现“工作流未能继续：MODEL_ABORTED”，随后出现“已停止”。交接的 SQLite 快照显示项目最终为 `stopped`，没有 `artifact_revisions` 或 `step_checkpoints`；事件顺序为 `project_created`、`project_message`、`agent_tool_call`、`project_stopped`、`agent_execution_failed`、`step_cancelled`。

## 定位与修复

`lark-channel.ts` 的调度任务把 `runner.resume()` 的取消异常交给通用失败回帖，未读取已持久化的 `stopped` 状态。现在 `/stop` 的同步确认是唯一停机回执；调度任务结束时若项目已停止，不再发送失败、重复状态或尚未发出的阶段进度。真实失败仍回错误摘要和 `/retry`。

工作流把取消时已知的模型 token 和费用记为 `agent_execution_cancelled` 与 `step_cancelled`，预算聚合包含该用量；取消不再产生新的 `agent_execution_failed`。不写取消书签，因为书签只代表可复用的已完成节点，取消证据留在事件账本。历史测试项目中的旧事件不修改。

## 自动化与真实复测

`npm test` 的传输层回归模拟群内立项、模型等待中 `/stop`、模型取消异常和另一项目真实失败，断言停机话题只有立项与一条停机确认，真实失败仍收到一次失败回执。模型执行回归断言取消后 `agent_execution_failed` 为 0、费用与已知 token 保留、项目状态为 `stopped`、完成书签为 0。

修复版真实飞书复测中，先暂停并禁用了旧长连接服务。测试项目 `c36f1f8d…` 接收需求后立即 `/stop`，同一话题只有“已接收”“已停止”两条 Bot 回执，没有 `MODEL_ABORTED`。SQLite 显示 `status=stopped`、`spent_usd=0.00005707`，事件依次为 `project_created`、`project_message`、`agent_tool_call`、`project_stopped`、`agent_execution_cancelled`、`step_cancelled`；`artifact_revisions=0`、`step_checkpoints=0`。这次实测覆盖模型生成中的急停与单一回执；多文件发布中急停由自动化回归覆盖。
