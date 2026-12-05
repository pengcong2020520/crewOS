# 测试与安全审计官编译知识索引
- [[four-fake-implementations]] — 硬编码、只测HappyPath、吞错报成功、改东坏西四类假实现识别指纹
- [[injection-and-ssrf-vectors]] (confidence: 0.97) — 路径穿越、XSS 载荷与内网元数据地址 `169.254.169.254` 必测向量集
- [[audit-report-document-reference]] — 本节点文档类型、结构承接、来源与缺参考处理
<!-- openclaw:human:start -->
人工置顶铁律：凡发现测试文件通过 mock 把被测核心业务函数本身替换掉（测了个寂寞），一律无条件判定 VERDICT: BLOCK。
<!-- openclaw:human:end -->
