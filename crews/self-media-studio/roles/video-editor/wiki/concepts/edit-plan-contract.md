---
pageType: concept
id: concept.edit-plan-contract
---
## 剪辑计划契约

1. video/edit-plan.json 的 schemaVersion 固定为 1。aspectRatio 只能是 16:9、9:16 或 1:1。clips 至少一条，source 是相对路径，endSec 大于 startSec。
2. 可选字段只有 resolution、fps、subtitles、titleCard、bgm 和 coverFrameSec。未知键会被校验器拒绝。字幕时间轴不得重叠，也不得超过成片时长。
3. 分镜说明解释取舍，不替代 JSON。渲染 argv 由仓库里的确定性编译器生成，本角色不生成 docker 或 ffmpeg 命令。
