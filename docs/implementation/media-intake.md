# 媒体预处理：本地收件箱、时间轴 ASR 与视觉分镜

本页记录基础媒体原语与 C2 可选剪辑简报库；C2 不改工作流引擎、角色运行时、数据库、Crew 包或飞书钩子。飞书小附件仍走 `apps/server/src/gateway/intake/`（文档约 20 MiB，图片约 10 MiB）。大于该上限的原始音视频放在本机目录 `CREWOS_MEDIA_INBOX_DIR`，由收件箱解析器按相对路径取出。当前飞书钩子只做探测，不读取 C2 时间轴或视频帧。

没有新的 npm 依赖。基础单测使用本地 HTTP 桩和注入的执行器；C2 另有可选的真实固定镜像合成视频测试。本机 ASR 推理使用外部 Python 环境中的开源 FunASR，不访问云 ASR。

## 收件箱 `resolveInboxMediaFile`

`resolveInboxMediaFile(inboxRoot, relativeRef, opts?)` 返回 `{ absolutePath, relativePath, sha256, sizeBytes, extension, mimeType }`。

- 默认最大 2 GiB。`sha256` 用 `createReadStream` 计算，不把整文件读进一个 `Buffer`。
- 先 `lstat` 拒绝根目录和路径上每一段符号链接，再 `realpath`。解析结果必须仍在根目录实路径之内。
- 拒绝 NUL、绝对路径、空段、`.`、`..`、未允许的扩展名、目录、缺失文件和超限文件。
- 默认扩展名：视频 `mp4/mov/mkv/webm/m4v`，音频 `mp3/wav/m4a/aac/flac/ogg`，图片 `png/jpg/jpeg/webp`，字幕 `srt/vtt/ass`。`mimeTypeForInboxExtension` 给出对应 MIME。

失败码：`MEDIA_INBOX_INVALID_REF`、`NUL`、`ABSOLUTE`、`TRAVERSAL`、`EXTENSION`、`ROOT`、`SYMLINK`、`NOT_FOUND`、`NOT_FILE`、`ESCAPE`、`SIZE`、`UNREADABLE`。

硬链接不会被 `realpath` 拨到目录外，因此不在符号链接规则里。调用方应只把受控目录交给这个函数。

## 视觉 `VisionClient`

三元组按 `VISION_BASE_URL || MODEL_BASE_URL`、`VISION_API_KEY || MODEL_API_KEY`、`MODEL_VISION_NAME || MODEL_NAME` 解析。`http://` 只允许回环、Lima/Docker 宿主名和 RFC1918；公网必须是 `https://`。回环和 Lima/Docker 宿主省略密钥时用 `local`。

`summarizeImage` 只接受不超过 10 MiB 的 PNG、JPEG、WEBP（按文件头识别，声明的 MIME 必须一致），把字节编码成 `data:<mime>;base64,...`，POST 到 OpenAI 兼容的 `/v1/chat/completions` `image_url`。返回 `{ summary, model, usage: { inputTokens, outputTokens }, elapsedMs }`。超时默认 60 秒。错误文本里长度不少于 4 的密钥会换成 `[redacted]`，请求体不会写进错误。

本机 Ollama 示例：`VISION_BASE_URL=http://127.0.0.1:11434/v1`，`MODEL_VISION_NAME=qwen3-vl:2b-instruct`。

## ASR

`AsrTranscript` 至少包含 `{ segments: [{ startSec, endSec, text }], srt, plainText }`；词级提供者还返回 `words[]`（可选 `confidence`）与本地引擎／模型版本。`segmentsToSrt` 使用 `HH:MM:SS,mmm`。

- `OpenAiCompatibleAsrClient` 使用 `ASR_BASE_URL`、`ASR_API_KEY`、`ASR_MODEL`。回环主机同样可以把密钥默认成 `local`。上传是 `multipart/form-data` 的 `/v1/audio/transcriptions`，`response_format=verbose_json`，请求句段和词时间戳。文件用 `openAsBlob`，不先整文件读入内存。C2 的剪辑简报不接受此 HTTP 实现。
- `WhisperCliAsrClient` 用 `execFile` 的 argv 数组调用本机 `whisper-cli`（`-m -f -oj -of`）或 OpenAI `whisper`（位置参数加 `--output_format json`）。禁止 shell 程序名，也禁止参数 `-c` / `--command`。stdout 若已是 JSON 或 SRT 就直接解析，否则读取临时目录里的 `.json` / `.srt`。支持 `segments[].start/end` 和 whisper.cpp 的 `transcription[].timestamps`。
- `LocalWordCliAsrClient` 用配置提供的可执行文件、argv 模板和引擎／模型版本运行本机 JSON 词时间戳命令；只替换唯一的 `{input}`，不走 shell 或 HTTP。仓库的 [`local-word-asr.py`](../../scripts/local-word-asr.py) 是可选的 FunASR 本地桥，三个模型目录必须预先存在。它把模型原始句段和词时间戳输出为 JSON；无法一一对齐词与时间戳时失败，不推算词时码。FunASR 软件为 [MIT](https://github.com/modelscope/FunASR/blob/main/LICENSE)；本机验证的 SeACo Paraformer [模型卡](https://modelscope.cn/models/iic/speech_seaco_paraformer_large_asr_nat-zh-cn-16k-common-vocab8404-pytorch) 标为 Apache-2.0，VAD 和标点模型各自模型卡也标为 Apache-2.0。模型权重不在仓库中。

## 预处理缓存

`preprocessMediaAsset` 先读 `<cacheDir>/<sha256>.json`。命中则直接返回，不再调用 `probeFn`、ASR 或视觉。未命中时：

1. `probeFn` 提供时长、分辨率和静音。`parseSilenceDetectStderr` 配对 ffmpeg `silencedetect` 的 `silence_start` / `silence_end`；没有结束的起点会被丢掉。负数区间也会丢掉。
2. 视频和音频才调用 ASR。图片不转写。
3. 提供了 `vision` 和 `extractKeyframesFn` 时，视频和图片才做关键帧摘要，最多 24 帧。
4. 组装 `MediaBrief`：`sha256`、`kind`、`durationSec`、`resolution`、`silences`、`transcript`、`keyframes`、`markdownSummary`。
5. 删掉宿主绝对路径后再写入缓存。写入是同目录临时文件加 `rename`，模式 `0600`。缓存文件本身若是符号链接，或 JSON 损坏，则失败关闭，不会把符号链接当缓存读走。

`createLocalProbeRunner` 依次 `execFile('ffprobe', …)` 和 `execFile('ffmpeg', silencedetect …)`，argv 不经过 shell。单测注入执行器，不启动真实 ffmpeg。

## C2 剪辑简报库

`preprocessMediaAssetForEditing` 是独立的可选入口；当前飞书 `inbox:` 钩子仍只调用上述基础预处理。调用方提供已验证 SHA、本机 probe、固定摘要镜像等声明式关键帧设置、Vision 三元组和明确的隐私判定；有音轨时还提供 `LocalWordAsrTranscriber`，无音轨视频直接做镜头分析。需要遮挡时，C2 与 C3 共用证据核验函数，读取 C1 manifest／QC 原始字节并核对完整字段、文件 SHA 和派生件字节，还须由 C9 后续接入的可信负责人批准核验接口确认这组哈希。调用者的批准状态文字和自报帧来源都不构成授权；库自身在固定 rootless、无网沙箱解码已核验的派生件，并在同一解码帧中逐像素确认当前有效遮挡矩形实心不透明，然后才制成视觉请求 PNG。默认只向回环或 Lima/Docker 宿主视觉端点发送帧；显式允许远端时也只可发已遮挡帧，且拒绝重定向。音频原声仍在本机转写，不经视觉端点。

新简报保存源 SHA 对应的词、句段、镜头起止与关键帧时码；每帧记录 [FFmpeg `blurdetect`、`signalstats`、`scdet`](https://ffmpeg.org/ffmpeg-filters.html) 指标和结构化主体／人脸／屏幕字摘要。`blurdetect` 对无边缘的平色帧可返回 `nan`，结果保留为“不可测”，不误判清晰。C2 缓存文件名由源 SHA 和版本化分析键组成，分析键覆盖 ASR 模型、显式视觉模型修订版、固定镜像／滤镜参数以及遮挡 manifest／QC／派生件 SHA；未给视觉修订版时不读写该分析缓存。动态文字中的主机绝对路径按路径形状脱敏，覆盖任意挂载前缀及紧贴中文正文的路径。

## 验证

```bash
rm -rf dist && npm ci
npm run check
npm run check:clean-runtimes
npm test
npm audit --omit=dev
```

单测不调用 Ollama，CI 也不依赖本机模型。`test/local-keyframes-sandbox.test.ts` 在设置 `CREWOS_MEDIA_FFMPEG_IMAGE` 后，于同一固定 rootless、无网镜像生成三段平色合成视频并验证 1 秒、2 秒切点，同时验证真实解码的实心黑矩形通过、非黑矩形阻断；未设置时跳过。默认 `5s` 间隔最多 `256` 帧，36 分钟素材会因 `KEYFRAME_LIMIT` 阻断；调用库时可调大 `intervalSec`（不超过 `60s`），并将镜头起点帧计入总数。C2 真机验证只涉及本机库，不代表飞书现场接线。

## 本机 Ollama 抽查

2026-12-07 抽查前 `127.0.0.1:11434` 没有进程。临时执行 `ollama serve` 后，已安装的模型包含 `qwen3-vl:2b-instruct`。用 `VisionClient` 直连 `http://127.0.0.1:11434/v1`，密钥 `local`，模型 `qwen3-vl:2b-instruct`，发送一张 64×64 合成 PNG（蓝底、中央黄方块，161 字节）。返回：

- `summary`: `A blue background with a yellow square in the center.`
- `model`: `qwen3-vl:2b-instruct`
- `usage`: `inputTokens` 1052，`outputTokens` 12
- `elapsedMs`: 3796

临时图片已删除。抽查前该端口没有服务，抽查后停止了这次启动的 `ollama serve`。费用为 $0，没有调用付费云。
