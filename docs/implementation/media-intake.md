# 媒体预处理：本地收件箱、时间轴 ASR 与视觉分镜

本变更只增加离线可测的媒体原语。它不改工作流引擎、角色运行时、数据库或 Crew 包。飞书小附件仍走 `apps/server/src/gateway/intake/`（文档约 20 MiB，图片约 10 MiB）。大于该上限的原始音视频放在本机目录 `CREWOS_MEDIA_INBOX_DIR`，由下面的收件箱解析器按相对路径取出。模型只读时间轴 JSON / Markdown，不读多兆视频字节。

没有新的 npm 依赖。测试使用本地 HTTP 桩和注入的 `ffprobe` / `whisper` 执行器，不访问付费云，也不要求本机安装 ffmpeg。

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

`AsrTranscript` 一律是 `{ segments: [{ startSec, endSec, text }], srt, plainText }`。`segmentsToSrt` 使用 `HH:MM:SS,mmm`。

- `OpenAiCompatibleAsrClient` 使用 `ASR_BASE_URL`、`ASR_API_KEY`、`ASR_MODEL`。回环主机同样可以把密钥默认成 `local`。上传是 `multipart/form-data` 的 `/v1/audio/transcriptions`，`response_format=verbose_json`。文件用 `openAsBlob`，不先整文件读入内存。
- `WhisperCliAsrClient` 用 `execFile` 的 argv 数组调用本机 `whisper-cli`（`-m -f -oj -of`）或 OpenAI `whisper`（位置参数加 `--output_format json`）。禁止 shell 程序名，也禁止参数 `-c` / `--command`。stdout 若已是 JSON 或 SRT 就直接解析，否则读取临时目录里的 `.json` / `.srt`。支持 `segments[].start/end` 和 whisper.cpp 的 `transcription[].timestamps`。

## 预处理缓存

`preprocessMediaAsset` 先读 `<cacheDir>/<sha256>.json`。命中则直接返回，不再调用 `probeFn`、ASR 或视觉。未命中时：

1. `probeFn` 提供时长、分辨率和静音。`parseSilenceDetectStderr` 配对 ffmpeg `silencedetect` 的 `silence_start` / `silence_end`；没有结束的起点会被丢掉。负数区间也会丢掉。
2. 视频和音频才调用 ASR。图片不转写。
3. 提供了 `vision` 和 `extractKeyframesFn` 时，视频和图片才做关键帧摘要，最多 24 帧。
4. 组装 `MediaBrief`：`sha256`、`kind`、`durationSec`、`resolution`、`silences`、`transcript`、`keyframes`、`markdownSummary`。
5. 删掉宿主绝对路径后再写入缓存。写入是同目录临时文件加 `rename`，模式 `0600`。缓存文件本身若是符号链接，或 JSON 损坏，则失败关闭，不会把符号链接当缓存读走。

`createLocalProbeRunner` 依次 `execFile('ffprobe', …)` 和 `execFile('ffmpeg', silencedetect …)`，argv 不经过 shell。单测注入执行器，不启动真实 ffmpeg。

## 验证

```bash
rm -rf dist && npm ci
npm run check
npm run check:clean-runtimes
npm test
npm audit --omit=dev
```

单测不调用 Ollama，CI 也不依赖本机模型。

## 本机 Ollama 抽查

2026-12-07 抽查前 `127.0.0.1:11434` 没有进程。临时执行 `ollama serve` 后，已安装的模型包含 `qwen3-vl:2b-instruct`。用 `VisionClient` 直连 `http://127.0.0.1:11434/v1`，密钥 `local`，模型 `qwen3-vl:2b-instruct`，发送一张 64×64 合成 PNG（蓝底、中央黄方块，161 字节）。返回：

- `summary`: `A blue background with a yellow square in the center.`
- `model`: `qwen3-vl:2b-instruct`
- `usage`: `inputTokens` 1052，`outputTokens` 12
- `elapsedMs`: 3796

临时图片已删除。抽查前该端口没有服务，抽查后停止了这次启动的 `ollama serve`。费用为 $0，没有调用付费云。
