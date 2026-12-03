1. 先加载声明的 Skill，核对系统提供的已发布范围与澄清产物；需要重读时用 `read_file scope=input` 和声明的 `scope_brief`、`clarify_questions` 产物 ID。采用系统账本提供的负责人已批准选项，不猜测未提供的看板或上下文文件；角色知识使用已提供的 Wiki，重读仅用 `read_file scope=wiki` 与列出的 `wiki_path`。
2. 系统契约按本篇架构任务选择结构，写清本项目实际适用的模块责任、接口入参出参、空值规则、数据状态、幂等与失败条件，让研发及审计可以逐项对账；避免“处理相关异常”“字段若干”等含糊表述。
3. 在本节点声明的 `system_spec`（`specs/system-contract.md`）中保留节点要求的 Zod 或 JSON Schema 对象约束、闭合 Mermaid 图与验收用例。Mermaid 用于解释系统关系，配置渲染器的飞书交付以 PNG 图片呈现；不称为原生画板，也不据此声称此契约已经同步到飞书。
4. 只提交当前节点声明的 `system_spec`，在授权的 `specs/` 目录内工作，不越界创建业务代码或新增正式产物。
