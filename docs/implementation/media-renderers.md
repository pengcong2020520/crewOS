# 媒体渲染原语：EDL、media-ffmpeg 沙箱与公众号内联样式

本变更只提供可单测的纯函数，不启动 ffmpeg，不访问网络，也不把计划接进工作流引擎。模型只允许提交 `edit-plan.json`；渲染参数是 `execFile` 用的 argv，禁止拼接成 `sh -c`。

## EditPlan

`validateEditPlan` 对未知 JSON 失败关闭，并返回补齐默认值后的新对象。

| 字段 | 约束 |
| --- | --- |
| `schemaVersion` | 只能是 `1` |
| `aspectRatio` | `16:9`、`9:16`、`1:1` |
| `resolution` | 可省略。默认依次为 `1920x1080`、`1080x1920`、`1080x1080`。自定义时宽高为 160–3840 的偶数，且与比例严格一致 |
| `fps` | `24`、`25`、`30`、`60`，默认 `30` |
| `clips` | 1–100 条。`source` 为相对路径；`endSec > startSec`；各片段时长与片头合计大于 0 且不超过 3600 秒 |
| `subtitles` | 可选，最多 400 条。时间轴单调、不重叠、落在成片时长内；单条正文不超过 180 个码位 |
| `titleCard` | 可选。默认 3 秒，允许 0.5–15 秒 |
| `bgm.volumeRatio` | `0` 到 `1` |
| `coverFrameSec` | 可选，必须小于成片时长 |

相对路径只允许规范化的 `目录/文件名`。段字符集是 `[A-Za-z0-9._-]`，且不能以 `.` 或 `-` 开头。拒绝绝对路径、NUL、空段、`.`、`..`，以及空格、引号、`$`、反引号、管道、分号、重定向等 shell 元字符。前缀 `./` 会去掉一层。

失败码以 `EDL_INVALID_` 开头，包括 `PLAN`、`FIELD`、`SCHEMA_VERSION`、`ASPECT_RATIO`、`RESOLUTION`、`FPS`、`CLIPS`、`CLIP`、`PATH`、`TIMING`、`DURATION`、`SUBTITLES`、`TITLE_CARD`、`BGM`、`COVER`。

`generateSrt` 再次校验字幕，输出标准 `HH:MM:SS,mmm` 的 `.srt`。调用方在运行渲染 argv 之前，把这份文本写到输出目录的 `captions.srt`。

## ffmpeg argv 与 media-ffmpeg 沙箱

`compileFfmpegArgs(plan, { inputsDir, outputsDir })` 先重新校验计划，再给出三组 argv：

1. `renderArgs`：按片头、片段顺序 trim，缩放到目标比例后用黑边 pad，再 concat。可选 `silenceremove`、0.4 秒淡入、BGM `amix`，以及 `subtitles` 烧录。视频是 `libx264` + `yuv420p`，音频是 `aac`，并带 `-movflags +faststart`。产物是 `final-video.mp4`。
2. `contactSheetArgs`：从成片均匀抽取 9 帧，拼成 `preview-sheet.jpg`。
3. `coverArgs`：仅在设置了 `coverFrameSec` 时存在，抽出 `cover.jpg`。

传给 ffmpeg 的目录在容器内应是 `/inputs` 和 `/outputs`。片段必须带音轨；纯视频应先用探针拒绝。片头文字使用镜像内固定字体 `/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf`。滤镜图里的标题会转义冒号、分号、逗号、方括号、百分号、引号和反斜杠，因此标题内容不能切断 `-filter_complex` 这一个参数。

`buildMediaSandboxDockerArgs` 生成 `docker run` argv，镜像必须是小写 `name@sha256:` 加 64 位十六进制，不能带浮动 tag。固定安全边界：

- `--network=none`
- `--read-only`
- `--cap-drop=ALL`
- `--security-opt=no-new-privileges:true`
- `--user=65534:65534`
- `--memory=2g` 与 `--cpus=2`（可降到文档化的更小档，不能提高）
- `/inputs` 只读绑定，`/outputs` 读写绑定
- 命令只允许 `ffmpeg` 或 `ffprobe`，工作目录是 `/outputs`

宿主目录必须是绝对路径，不能是文件系统根，也不能含 `..` 或逗号。两个挂载不能是同一路径。

## media_probe_valid

`validateMediaProbe` 接受 `ffprobe -v quiet -print_format json -show_format -show_streams` 的对象或 JSON 字符串。通过时 `summary` 含 `durationSec`、`width`、`height`、`hasAudio`、`videoCodec`，有音轨时还有 `audioCodec`。

失败关闭的情况：JSON 损坏、缺 format/streams、时长不大于 0、`size <= 0`、没有可用视频流、编码名或分辨率非法、要求音轨但没有、低于 `minWidth` / `minHeight`、或时长超出 `minDurationSec` / `maxDurationSec`。对应问题码以 `PROBE_` 开头。

## 公众号内联样式

`renderWechatArticle` 把标题、作者和一小段 Markdown 渲染成片段，而不是完整 HTML 文档。视觉胶囊与 `wechat-article-publisher` 的 `themes.md` 一致，只用纯色 hex：`gallery-white`、`mist-report`、`warm-paper`、`mono-margin`、`quiet-tech`（默认）、`dark-editorial`。胶囊 id 只作为参数，不会写进标题、作者或正文。`h1`–`h3`、段落、引用、有序/无序列表、围栏代码、表格，以及独占一行的图片，都会带内联 `style`。图片输出为：

```html
<figure style="..."><img src="..." alt="..." style="..."><figcaption style="...">...</figcaption></figure>
```

不产生 `class`、`<style>`、`<script>`、外链样式或事件属性。正文里的 `<` 会转义。`javascript:`、`data:`、`vbscript:`、`file:` 链接只保留文字，同协议的图片不写进 `src`。本地图片路径与 EDL 一样拒绝穿越；`referencedAssets` 是相对 `assetsDir` 的规范化路径。图片要独占一行。`assetsDir` 只作为根目录约束，允许 `.`。有序/无序列表的每个 `<li>` 均用单段 `<p style="margin:0;...">` 包裹行内内容，且 `<strong>` 显式声明 `display:inline;`，避免微信公众平台编辑器在解析裸 `<li>` 子节点时将 `</strong>` 与紧随其后的全角冒号 `：` 拆成独立块级段落而产生异常换行。

`validateWechatArticle` 是 `wechat_article_valid` 闸门，默认至少 200 个非空白字符。它检查非空 `h1`、至少一个标题、每个本地图片都在 `availableAssets`、HTML 中没有原始 script / `javascript:` URL / `on*=` 属性，以及关键容器都带非空内联 `style`。样式必须留在微信白名单内：禁止 `<style>`、`rgba` / `rgb` / `hsl`、渐变、`box-shadow`、`position`、伪元素，以及带透明通道的 hex。违规记为 `WECHAT_STYLE_NOT_WHITELISTED`。`requireImage` 为真时还必须有 `<img>`。渲染函数发现路径穿越会抛错；校验函数对已经生成的坏 HTML 返回 `issues`，不抛错。
