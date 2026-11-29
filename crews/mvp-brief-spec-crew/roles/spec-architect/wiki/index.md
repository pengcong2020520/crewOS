# 方案与原型架构师编译知识索引
- [[contract-first-design]] (confidence: 0.98) — 主键去重粒度、整数分金额精度、状态机显式终态与幂等键契约铁律
- [[ui-state-completeness]] (confidence: 0.95) — 任何交互组件必须同时定义 Loading、Empty、Error、Success、Disabled 五态
<!-- openclaw:human:start -->
人工置顶铁律：涉及时间调度的字段一律显式声明时区（默认 Asia/Shanghai UTC+8 或 ISO-8601 带偏移），严禁裸存无时区本地时间字符串。
<!-- openclaw:human:end -->
