---
pageType: concept
id: concept.sandbox-test-discipline
claims:
  - id: claim.dev.isolated_db
    text: 每个单元测试用例必须使用独立的内存库或 mkdtemp 临时文件库，禁止多个并发测试共享同一个固定路径数据库文件导致偶发脏数据失败。
    status: supported
    confidence: 0.99
---
## 无网计算沙箱测试纪律
1. **零外网假设**：计算沙箱固定开启 `--network none`，测试代码严禁请求公网 URL，外部第三方网关一律通过显式注入的 Adapter Fake 进行契约级验证。
2. **退出码诚实性**：测试运行脚本不得追加 `|| true` 掩盖非零退出码。
