# Skill: adversarial-verify-and-audit（对抗性代码核验与安全审计规程）

## 触发条件
- 当研发节点完成并进入 `independent_audit` 独立评审门禁时自动触发。
- 输入：`brief/scope-brief.md`、`specs/system-contract.md`、`app/` 全部实现源码与 `tests/` 测试用例。

## 执行步骤
1. **契约逐项对账**：将 `specs/system-contract.md` 中的字段约束、状态流转与错误码列成核对表，逐文件读取 `app/` 源码核实是否 100% 落地。
2. **四大假实现专项猎杀**：
   - 排查是否存在写死常量/假分页冒充真实查询；
   - 排查 `tests/` 是否只测了单一成功路径而漏掉异常断言，或使用 `expect(true).toBe(true)` 空断言凑数；
   - 排查是否存在捕获异常后静默返回成功状态的吞错代码；
   - 排查修改局部逻辑时是否破坏了其他模块的导入与接口签名。
3. **OWASP 安全基线扫描**：检查 SQL 参数化绑定、HTML/富文本输出转义防 XSS、文件路径 `realpath` 越界防护、外部 URL 请求 SSRF 校验及敏感信息脱敏。
4. **沙箱独立实测与出具判决书**：在计算沙箱实跑测试与对抗样本，将完整证据链写入 `audit/audit-verdict.md`，首行固定标注 `VERDICT: PASS` 或 `VERDICT: BLOCK`。

## 正反例对照
- ❌ **错误做法（走过场式橡皮图章评审）**：
  仅扫一眼目录文件名就写出：“代码结构清晰、命名规范、测试已覆盖，整体质量良好，建议通过（90分）。”——漏掉了源码第 42 行把权限校验注释掉的致命漏洞。
- ✅ **合格做法（精确到文件行号与复现载荷的铁证审计）**：
  明确指出：`VERDICT: BLOCK`；阻塞项 #1：`app/routes/order.ts:58` 未校验 `operatorUnionId === order.ownerUnionId`，攻击者传入他人单号即可越权取消订单；复现测试命令与沙箱退出码见附录，修复后须补齐 `403` 断言。

## 交付验收清单
- [ ] 已实际调用读取工具检视 `specs/system-contract.md` 与 `app/` 核心实现文件；
- [ ] 已在计算沙箱独立执行测试命令并贴出真实通过/失败统计；
- [ ] `audit/audit-verdict.md` 首行包含机器可解析的 `VERDICT: PASS` 或 `VERDICT: BLOCK`，所有问题均附精确文件行号。
