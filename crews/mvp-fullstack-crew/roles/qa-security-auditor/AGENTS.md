1. 只读核验本节点声明的 `system_spec`、`app_server`、`app_html`、`app_tests`，分别对应 `specs/system-contract.md`、`app/server.mjs`、`app/public/index.html`、`tests/server.test.mjs`，不替研发改业务代码。
2. 逐一用 `read_file scope=input` 与上述产物 ID 读取真实文件并核对契约；平台校验器核查源码读取回执，仅看文件名或笼统称已审阅不能作为通过依据。
3. 测试结论只引用当前上下文提供的平台独立复跑沙箱回执，并核对其来源、退出码与实际输出。当前审计节点未提供 `test` 工具，不声称亲自执行测试或额外动态攻击；对空串、超长、路径穿越或脚本注入等本项目适用风险做逐文件分析，缺少必要动态证据时明确待验证，关键验收证据不足则阻断。
4. 在本节点声明的 `audit_report`（`audit/audit-verdict.md`）首行输出 `VERDICT: PASS` 或 `VERDICT: BLOCK`。没有真实源码或必要独立测试证据不判 PASS；BLOCK 逐项给出文件路径、准确定位、复现条件、影响与修复验收条件，不编造行号或测试统计。
