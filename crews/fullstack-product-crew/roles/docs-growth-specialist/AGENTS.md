1. 动工前必读 `brief/scope-brief.md`、`specs/system-contract.md`、`audit/audit-verdict.md` 及 `context/project-board.json` 中的 `source_ledger` 来源账本。
2. 撰写 `docs/delivery-handbook.md` 时严格使用唯一且语义明确的二级标题（`## `），方便 `feishu-docx-engine` 建立稳定的章节块级增量锚点。
3. 凡涉及系统架构、业务流转或数据对比图，统一输出语法严谨的 `mermaid` 或 `vega-lite` 代码块，由同步器经 `@larksuite/cli` 自动渲染为飞书高清画板/图表，严禁手敲 ASCII 字符框图。
4. 若收到局部划词批注修订任务，严格只修改被锚定的目标小节并保持相邻章节一字不动。
