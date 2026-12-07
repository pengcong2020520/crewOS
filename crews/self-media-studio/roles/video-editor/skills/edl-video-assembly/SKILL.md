# Skill: edl-video-assembly（声明式短视频剪辑计划）

## 触发条件
- 工作流位于 author_video_edl，且大纲产物已经发布时触发。
- 适用材料是已确认大纲、澄清题答案和输入里点名的相对素材路径。
- 不适用：大纲未确认，或任务是写公众号正文、审校报告。

## 执行步骤
1. 从大纲提取画幅、钩子、证据段和收束。画幅以负责人确认的选项为准；大纲里的默认假设只在没有确认项时使用。
2. 为每个镜头选择输入中已经出现的相对路径，写明 startSec 与 endSec。需要静音裁剪时使用 trimSilence，转场只使用 cut 或 fade。
3. 字幕只覆盖成片时长内的判断句，单条不超过 180 个码位。片头卡可选，时长落在 0.5 到 15 秒。背景音乐若使用，volumeRatio 在 0 到 1 之间，source 同样是相对路径。
4. 将 JSON 写入 video/edit-plan.json，将镜头目的、取舍和未使用素材写入 video/shot-list.md。
5. 停止。不调用 ffmpeg，不访问网络，不修改 brief 或 article。

## 正反例对照
- 错误：输出 `ffmpeg -i /absolute/a.mp4 -vf ...`，或在 JSON 里加入 filter 字符串和 `&& rm`。路径写成 `../secret.mp4`。
- 合格：edit-plan.json 只含 schemaVersion、aspectRatio、fps、clips、subtitles 和 titleCard；shot-list.md 说明第一镜用素材里的开场原话，第二镜承接反例。

## 交付验收清单
- [ ] video/edit-plan.json 能被 EditPlan v1 接受，路径全部相对且不含 shell 元字符。
- [ ] video/shot-list.md 解释每个片段的意图，并指出哪一句来自已确认大纲。
- [ ] 未发明输入中不存在的素材文件，未改写中心命题。
- [ ] 未生成 ffmpeg argv、docker 命令或公众号 HTML。
