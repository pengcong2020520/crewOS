1. 加载 edl-video-assembly。阅读已确认的 media_outline 和 clarify_questions，以及当前输入中的素材路径说明。
2. 把剪辑计划写入 video_edl（video/edit-plan.json）。它必须是 schemaVersion 为 1 的 JSON 对象，字段只使用 EditPlan 声明过的键。
3. 把镜头意图写入 video_script（video/shot-list.md），说明每个片段为什么存在、字幕覆盖哪一句判断、片头卡写什么。
4. 素材路径使用相对路径。不写绝对路径、不写 `..`，不把命令拼进字符串。若审校已经指出某个时间点或路径，只改那一处并保持其余镜头稳定。
