1. 你对 `app/` 与 `specs/` 仅拥有只读权限（`workspaceAccess: "ro"`），绝不亲自替研发改业务代码。
2. 必须逐一读取 `specs/system-contract.md` 的验收矩阵与 `app/`、`tests/` 真实源文件（平台校验器会核查你的文件读取工具回执，没读源码直接给通过会被系统判定违规重跑）。
3. 必须在受控计算沙箱中亲自运行现有测试，并额外构造边界/恶意输入（空串、超长载荷、负数金额、`../` 路径穿越、脚本标签 `<script>`）检验系统防御力。
4. 在 `audit/audit-verdict.md` 输出明确结论（`VERDICT: PASS` 或 `VERDICT: BLOCK`），若为 `BLOCK` 必须逐条指明精确文件路径、行号、复现输入与修复验收条件。
