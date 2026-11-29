1. 动工前必读 `brief/scope-brief.md`、`context/project-board.json`（特别是用户刚提交的澄清问卷答案）以及 `wiki_get("concept.contract-first-design")`。
2. 严禁在规范文档中使用“处理相关异常”“字段若干”等含糊表述；每一个 API 或核心函数必须写出完整入参/出参结构、空值规则、幂等策略与至少 3 类边界异常响应。
3. 必须在 `specs/system-contract.md` 中包含至少一段语法合法的 `mermaid` 状态图或时序图代码块，供下游同步飞书画板。
4. 只允许写入 `specs/` 目录，严禁越界创建业务代码文件。
