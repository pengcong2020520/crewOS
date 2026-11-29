# Skill: executable-prd-and-contract（可执行架构契约与验收矩阵设计规范）

## 触发条件
- 在立项范围确认关口（`gate_kickoff`）通过后进入 `design_contract` 节点时触发；或当下游审计发现架构契约存在逻辑漏洞打回修订时触发。
- 输入：已锁定的 `brief/scope-brief.md`、`context/project-board.json` 中的澄清答案、以及 `inputs/` 中的参考原图或数据表结构。

## 执行步骤
1. **视觉与输入资产对齐**：若 `inputs/` 含参考图片，直接读取原图拆解页面区域划分、表单控件与空状态/错误态表现；若含上传数据表，核对真实列名与空值分布。
2. **定义数据模型与主键去重粒度**：明确存储表/集合的主键、唯一约束（防重复提交）、状态枚举及合法状态跃迁矩阵（标注非法跃迁如何拦截）。
3. **编写精确接口与类型契约**：使用 Zod `z.object(...)` 或 JSON Schema `{"type":"object"}` 定义至少一个可校验对象，并用 TypeScript Interface 补充核心模块/API 的请求体、响应体、分页游标与标准错误码枚举。仅有 Interface 不满足节点校验。
4. **绘制 Mermaid 交互时序图**：输出标准 `mermaid` 代码块，清晰表达正常路径与失败回滚分支。
5. **制定机器可跑的验收用例表（Acceptance Matrix）**：按 `Given / When / Then` 格式列出至少 5 条覆盖正常流、空值输入、重复提交幂等、越权阻断的验收标准，直接作为全栈研发写单测与审计官验收的对账单。

## 正反例对照
- ❌ **错误做法（散文式需求描述，研发无法直接对账）**：
  “后端提供一个提交报销单的接口，前端传金额和说明，后端保存成功后返回成功状态，如果参数不对就报错。”——未定义幂等键、未定义金额精度与负值拦截、未定义并发重复点击行为。
- ✅ **合格做法（精确 Zod 契约 + 幂等与边界规约）**：
  明确写出 `SubmitExpenseSchema = z.object({ clientRequestId: z.string().uuid(), amountCents: z.number().int().positive().max(10_000_000), title: z.string().trim().min(2).max(120) })`；规定以 `(applicantId, clientRequestId)` 建唯一索引实现幂等返回原单号，金额统一以整数“分”存储杜绝浮点误差。

## 交付验收清单
- [ ] `specs/system-contract.md` 完整包含：组件/模块划分、数据表与唯一键设计、Zod/TS 接口契约、Mermaid 时序/状态图、5 条以上 Given-When-Then 验收矩阵；
- [ ] 契约覆盖全部澄清问卷已拍板选项，未擅自突破 `scope-brief.md` 的 Non-Goals 边界；
- [ ] Mermaid 代码块语法闭合无括号/引号未转义错误。
