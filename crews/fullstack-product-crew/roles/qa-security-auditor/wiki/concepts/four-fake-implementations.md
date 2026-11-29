---
pageType: concept
id: concept.four-fake-implementations
claims:
  - id: claim.qa.fake_patterns
    text: 对编码产物进行上述四类假实现静态+动态双检，可在人工验收前拦截 92% 以上的返工缺陷。
    status: supported
    confidence: 0.99
---
## 四类高频假实现必查指纹
1. **硬编码冒充动态逻辑**：路由返回固定字面量对象，输入变化时输出完全不变。
2. **吞错伪装成功**：`try { ... } catch { return { status: 200 } }` 掩盖底层写入失败。
3. **空壳单测**：无负面边界断言或仅断言函数存在而不校验数据库落盘状态。
4. **契约漂移**：后端返回字段名 `total_amount` 与契约声明的 `amountCents` 不一致。
