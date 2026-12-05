# PR06 真实模型工具循环预检 · 2026-11-29

## 范围

用与本机服务相同的模型端点和两角色包，在独立临时 DB/工作区执行 `clarify_scope` 到人工关口。合成需求不含用户真实消息。脚本只汇报工具名称、轮数、模型 ID、费用、checkpoint 和产物 SHA256；凭据、提示词及产物正文不入库。

## 验收条件

1. 服务商真实响应至少两轮，调用 `load_skill`、`write_file` 与 `submit_questions`；没有任一工具或返回纯文本冒充完成都失败。
2. 范围书和问题文件通过原工作流校验并发布，项目停在 `waiting_gate`，首节点有唯一完成 checkpoint。
3. 费用为正且入项目账本；费用未知、超过单步/项目限额均不能发布。
4. 预检结束删除临时 DB/工作区，不启动飞书长连接。

定向假服务商回归仍覆盖工具越权、重复 ID、轮数/调用/时长上限、费用越线和取消。真实模型预检只证明该模型与所选节点的工具循环，外部飞书、Docker、ACP/OpenClaw 与生产账单对账另行验收。

## 现场结果

初跑：真实模型先 `load_skill`，随后尝试 `read_file` 的 `scope=input`；该节点没有上游输入，守卫返回 `TOOL_INPUT_NOT_DECLARED`，项目保持 `failed`，没有 checkpoint。根因是工具请求 Schema 错误地展示了未声明的 input scope。此失败表明权限守卫生效，也证明 Schema 需要按节点声明收窄。

修正后：`npm test` 85/85 通过；复跑真实模型返回 `waiting_gate`。模型 `gpt-6-luna` 经 5 轮完成 `load_skill`、`write_file`、`submit_questions` 和两次 `read_file`，累计费用 `$0.00209507`，首节点 checkpoint 1，两份正式产物通过非空、大小、格式与 SHA256 检查。完整正文与凭据未输出，预检结束删除临时 DB/工作区。

这次只验证真实模型服务商的首节点工具循环和本地账本，没有启动第二个飞书长连接，也未验证下一角色、外部文档或 Docker。
