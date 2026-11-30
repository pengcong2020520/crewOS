# PR14 飞书四类附件与来源引用现场验收

日期：2026-11-30。版本：`87559b4`（PR14 候选，已包含当日主分支）。测试只使用合成 PDF、DOCX、XLSX、PNG，发送到独立测试群的同一项目话题。候选服务使用独立 SQLite 和单群白名单；测试期间暂停业务应用的主长连接，结束后恢复常驻服务。

## 现场链路

1. 在群主屏发送 `/new PR14 多模态附件隔离联调…`。候选只创建一个项目，Bot 在原需求话题回复立项确认与范围关口卡。
2. 在该话题逐件发送四种附件。原生飞书客户端对 PDF、DOCX、XLSX 使用文件单独发送确认，对 PNG 使用话题回复输入框中的图片预览。每件均收到“附件处理中”及终态回执。
3. 飞书官方 `im.message.get` 逐件读回：四个附件的 `root_id` 和 `parent_id` 均为 `om_x100b7ffa7358ac90b4c1d42e099dc45`，`thread_id` 均为 `omt_18696b10740c1ce0`。同一话题的 `#协调官` 提问也具有相同根与话题 ID；未另建项目。

| 附件 | 飞书消息 ID | `source_ledger` 来源 ID | SHA-256 与本地合成样本 | 终态与定位 |
| --- | --- | --- | --- | --- |
| PDF | `om_x100b7ffa0f1cb0bcb0f6ee1963b9ca5` | `src_73b9d356e41645598e4db3fff42cdbf0` | `7879dd8da2c88bf09fe2731be88ba061088ee744ec60d6837cdbd210c1150e5a`，一致 | `ready`；第 1 页 |
| DOCX | `om_x100b7ffa0356bcb8cd0cc3a11efc24f` | `src_a04543ca68c442a697617be228b99591` | `92728dbb7ac9abada786e3ec08a82c799058d6d31836a6aca0a017c54bf9c907`，一致 | `ready`；标题路径 |
| XLSX | `om_x100b7ffa1e4c68a8cfdf1577289b046` | `src_868d87933f5841cb98953109cba73c19` | `b790942ec11871cbf15198add31ad4e74de63a13dcd9fd08e22805c0539dd59f`，一致 | `ready`；`Synthetic` 工作表、第 1～2 行、A/B 列 |
| PNG | `om_x100b7ffa1d5a00a4b4ff4b0b57ce7a2` | `src_f56aee99fa284241b6577b5b0d36e08c` | `b0e8a8eb92c36f8866407013c607f13127ae9f48b7f6750f236851d23426664d`，一致 | `needs_vision`，`INTAKE_VISION_FORBIDDEN`；未生成图片描述 |

隔离库有 1 个项目、4 条来源、3 条成功解析缓存。四件均有 `attachment_intent` 和 `attachment_reported` 事件；前三件另有 `attachment_ready`。Bot 对 PNG 明示“已保存；当前没有图像理解结果，图片内容未纳入分析”。

同话题发送 `#协调官` 询问三份可解析资料各一条事实及来源。真实模型回复分别引用上述 PDF、DOCX、XLSX 的正确 `source_id`，提取了 PDF“合成志愿者注册测试”、Word“不含真实个人数据”、Excel `Synthetic` 表的 `Test tickets=3`；这些事实与缓存中的解析原文逐项一致。对图片，回复明确无法理解内容、没有猜测。隔离库记录了 `role_chat_question`、模型用量和 `role_chat_reply`，用量为输入 2915、输出 232 token，估算费用 $0.0004803。

## 恢复与边界

候选收到终止信号后日志显示 `drained=true, pending=0`；主业务 LaunchAgent 已恢复 `running`，进程列表只有一个业务长连接。主库仍为 14 个项目（`done` 4、`stopped` 6、`waiting_gate` 4）、1 条渠道和 0 条执行租约，与切换前一致；候选数据没有写入主库。

候选分支重新运行 `npm test`：构建成功，218/218 项通过；本次仅更新验收文档，没有修改运行代码。

本轮验证了真实飞书下载、字节哈希、解析缓存、来源账本、原话题归属及角色引用。首条需求与附件同消息、附件与角色问题同消息、真实网络故障后的 UUID 补发、重复事件投递和生产无网容器未在租户现场重演；相关离线 harness 见[离线验收记录](../../implementation/multimodal-intake-offline-acceptance-2026-11-30.md)。没有视觉 provider，本轮不验收图片内容识别。
