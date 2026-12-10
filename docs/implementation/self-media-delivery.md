# 自媒体成片与公众号草稿投递

本变更把已经校验过的剪辑计划和公众号稿接到两条真实执行路径上：本机或沙箱里的 `ffmpeg` 出 MP4，以及微信草稿箱的先创建、后删除。执行器本身不改工作流引擎、数据库或 `crews/mvp-fullstack-crew`。飞书入口只在下面的运行时钩子一节里、并且只在显式环境变量打开时接入自媒体包。

维护者批准的是离线可重复的执行器。本页不把「argv 已生成」写成「已经发出成片或草稿」。

## 证据分层

| 层 | 这次实际做了什么 | 这次没有做 |
| --- | --- | --- |
| 渲染 argv | `executeEditPlanRender` 用注入的 `execFile` 断言 docker 与 local 的完整参数，进程不是 shell | CI 不启动 Docker，不拉取镜像 |
| 本机成片 | 测试机有 `ffmpeg` 和 `ffprobe` 时，用 lavfi 色条合成 1 秒素材，再走 `mode: 'local'` 写出真实 `.mp4` 并用 ffprobe 核对宽高和时长。这一条要求在 2 秒内结束 | 没有 ffmpeg 的 CI 只跳过这一条。其余 mock 测试仍然必跑 |
| 草稿箱 | `node:http` 模拟 `api.weixin.qq.com` 的 token、草稿查询、正文图、封面、创建和删除 | 不读取维护者本机的微信密钥，不访问公网微信接口 |
| 依赖 | `package.json` 与 `package-lock.json` 不增加包。HTTP、表单和进程都用 Node 24 自带能力 | 不引入上传 SDK |

因此，绿色测试证明协议、参数和失败关闭，不证明维护者的公众号 IP 白名单已经加好，也不证明某张 `name@sha256` 镜像已经在目标机器上。

## `executeEditPlanRender`

`apps/server/src/media/media-render-executor.ts` 导出 `executeEditPlanRender`。

1. `validateEditPlan` 失败就停止，不会起进程。
2. `hostInputsDir` 和 `hostOutputsDir` 必须是已存在的真实目录。最后一段是符号链接、路径里有 `..`、或输出文件的 realpath 跑出输出目录，都失败关闭。
3. `mode` 默认是 `docker`。镜像必须是 `name@sha256:` 加 64 位十六进制。argv 来自 `compileFfmpegArgs(plan, { inputsDir: '/inputs', outputsDir: '/outputs' })`，再交给 `buildMediaSandboxDockerArgs`。容器命令以 `ffmpeg` 开头。固定带上 `--network=none`、`--read-only`、`--cap-drop=ALL`、`--security-opt=no-new-privileges:true` 和 `--user=65534:65534`。执行方式是 `execFile(dockerBin, dockerArgv)`（默认读取 `CREWOS_DOCKER_BIN ?? 'docker'`）。在 POSIX 主机上运行时，会在容器执行期间临时为绑定挂载的目录补齐无根映射 UID `65534` 所需的最小权限位（`outputsDir` 在渲染期补 `o+rwx`、探测期收紧为 `o+rx`，`inputsDir` 尽力补 `o+rx`，`captions.srt` 设为 `0644`），并在 `finally` 中恢复原目录权限。
4. `mode: 'local'` 用宿主目录编译 argv，再 `execFile(ffmpegBin, renderArgs)`。`dockerBin`、`ffmpegBin` 或 `ffprobeBin` 的文件名如果是 `sh`、`bash`、`zsh` 或其他 shell，直接拒绝。
5. 计划里有字幕时，先把 `captions.srt` 写进输出目录，滤镜才会找得到它。
6. 进程返回后检查 `final-video.mp4`：文件存在、不是符号链接、`sizeBytes > 0`。`mode: 'docker'` 继续在同一固定摘要的只读挂载容器（`/outputs` 设为 `readonly`）里执行 `ffprobe -v error -print_format json -show_format -show_streams /outputs/final-video.mp4`，不依赖宿主机安装 `ffmpeg`/`ffprobe`；`mode: 'local'` 用本机 `ffprobeBin` 探测。确认 `kind === 'video'`、`durationSec > 0`，以及分辨率与画幅一致：`9:16` 是 `1080x1920`，`16:9` 是 `1920x1080`，`1:1` 是 `1080x1080`。
7. 返回 `{ outputPath, sizeBytes, durationSec, width, height, mode, argv, elapsedMs }`。失败信息只有 `MEDIA_RENDER_*` 或既有的 `EDL_` / `MEDIA_` 代码，不回传 stderr。

两条路径都不拼接 shell 字符串，也不设置 `shell: true`。

## `deploy/media-ffmpeg.Dockerfile`

基础镜像是固定摘要的 Alpine 3.22.8。构建时只安装 `ffmpeg` 和 `font-dejavu`，并把 `DejaVuSans.ttf` 链接到编译器写死的 `/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf`。不安装 curl、wget 或 netcat，并删掉同名命令入口。

沙箱传给容器的第一个参数是 `ffmpeg` 或 `ffprobe`，而 Docker 会把镜像名后面的参数追加给 `ENTRYPOINT`。镜像里的 `/usr/local/bin/ffmpeg` 只在第一个参数恰好是这两个名字时转去执行 `/usr/bin/ffmpeg` 或 `/usr/bin/ffprobe`，避免变成 `ffmpeg ffmpeg ...`。脚本不使用 `eval`。进程用户是 `65534:65534`，`ENTRYPOINT ["ffmpeg"]`。

`docker build` 本身要联网安装 apk 包。本仓库的 CI 不构建这张镜像。

## 微信草稿

`apps/server/src/media/wechat-draft-publisher.ts` 按 `publishing-pipeline.md` 发草稿。任何错误文本和返回值都不得出现 AppSecret、AppId 或 access_token。

### 密钥

`resolveWechatCredentials` 先读环境变量 `WECHAT_APPID` 和 `WECHAT_APPSECRET`。缺哪一项，才回落到 `KEY=VALUE` 文件。路径优先用调用方的 `configPath`，其次用 `CREWOS_WECHAT_CONFIG_PATH`，都没有则用 `~/.wechat/config`。显式路径会做 `lstat`：符号链接拒绝，代码是 `WECHAT_CONFIG_SYMLINK`。两个值仍然不全时抛 `WECHAT_CREDENTIALS_MISSING`。环境变量已经齐了就不再打开文件。

默认文件不可读时当作没有密钥，不顺着符号链接读。

### 接口顺序

`apiBaseUrl` 默认 `https://api.weixin.qq.com`。非 HTTPS 只允许 `isLocalLoopbackOrHostUrl` 为真的地址，给本机 HTTP 模拟器用。发任何请求之前，先确认 `draftPayload.author === ''` 且 `wechatValidation.ok === true`，并且封面和正文图都落在 `assetsDir` 内。

图片必须是真实文件，不能是符号链接，扩展名和文件头必须是 PNG、JPG、JPEG 或 WEBP，单张不超过 10 MiB。缺文件、`..` 或链接指向目录外都失败，且不会去换 token。

1. `GET /cgi-bin/token?grant_type=client_credential&appid=...&secret=...`
2. `POST /cgi-bin/draft/batchget`，正文是 `{"offset":0,"count":20,"no_content":1}`。最多 5 页、100 条。记下 `content.news_item[0].title` 与本次标题相同的 `media_id`。
3. 每张正文图 `POST /cgi-bin/media/uploadimg`，表单字段名是 `media`。用返回的 `url` 改写 HTML 里对应的本地 `<img src>`。不用 `material/add_material` 传正文图。
4. 封面 `POST /cgi-bin/material/add_material?type=image`，取 `media_id` 作为 `thumb_media_id`。
5. `POST /cgi-bin/draft/add`。JSON 用 `JSON.stringify` 的 UTF-8，不把中文转成 `\u` 转义。文章字段是 `title`、`author: ""`、`digest`、改写后的 `content`、`thumb_media_id`、`need_open_comment: 0`、`only_fans_can_comment: 0`。必须拿到非空的新 `media_id`。
6. 只有新 `media_id` 已经确认，并且 `replacePolicy === 'create_then_delete_old_same_title'` 时，才对旧的同标题草稿调用 `POST /cgi-bin/draft/delete`。新 id 不会被删。删除失败写入 `warnings`，不抛错，也不撤回新草稿。`create_only` 只查询、不删除。

返回 `{ mediaId, thumbMediaId, uploadedBodyImages, replacedDraftIds, warnings, title, replacePolicy }`。

### `40164` 与 IP 白名单

token 或其他接口返回 `errcode === 40164`，或 `errmsg` 含有 `invalid ip ... not in whitelist`（包括真实微信返回的 `invalid ip <ipv4> ipv6 ::ffff:<ipv4>, not in whitelist rid: ...` 格式）时，抛出 `WECHAT_IP_NOT_WHITELISTED:<出口 IP>`。IP 只从这句里提取，不转发原始 `errmsg`，因此不会把密钥或 access_token 带出去。

维护者把抛出的出口 IP 加进公众号后台的 IP 白名单后，才能从这台机器创建草稿。本执行器不会改白名单。

## CLI

`scripts/self-media-deliver.mjs` 读取：

- `--artifacts-dir` 下的 `video/edit-plan.json`、`article/wechat-draft.md`、`article/publish-spec.json`
- `--inputs-dir`、`--outputs-dir`、`--assets-dir`
- `--image <name@sha256:...>`
- `--mode docker|local`，默认 `docker`

不加 `--render` 或不加 `--publish-wechat` 时，只运行 `packageSelfMediaArtifacts`，向 stdout 打一行 JSON 摘要，不执行 ffmpeg，也不访问微信。`--render` 才调用 `executeEditPlanRender`。`--publish-wechat` 才调用 `publishWechatDraft`。脚本需要先 `npm run build`，因为它加载 `dist/` 里的模块。失败时 stderr 只有错误代码。

## 飞书运行时钩子

`apps/server/src/feishu-dev.ts` 用 `createSelfMediaChannelHooks(process.env)` 构造可选钩子。三个变量都未设置时，返回空对象，`connectBusinessChannel` 的行为与接入前一致，已有团队包不会进入自媒体分支。

| 变量 | 作用 |
| --- | --- |
| `CREWOS_MEDIA_INBOX_DIR` | 受控宿主目录。需求里的 `inbox:<相对路径>`（项目由 `/new` 或 @机器人 立项，不是单独的 `/run`）在 `runner.resume` 之前解析。非法、越界或缺失的引用会使项目变为 `failed`，群里只看到 `MEDIA_INBOX_*` 代码，工作流不开始。 |
| `CREWOS_MEDIA_FFMPEG_IMAGE` | 必须是 `name@sha256:` 加 64 位十六进制。它和上面的目录同时有效时，才对已完成项目调用 `executeEditPlanRender`（rootless Docker）。只设其中一个不会启动容器。 |
| `CREWOS_WECHAT_PUBLISH_ENABLED` | 仅 `1` 或 `true` 才调用 `publishWechatDraft`。未设置时不会访问微信。 |
| `CREWOS_WECHAT_CONFIG_PATH` | 可选。传给 `publishWechatDraft` 的显式密钥文件；不设则沿用发布器自己的环境变量和默认文件规则。 |

钩子只认 `pack_id === self-media-studio`，并且三份产物 `video/edit-plan.json`、`article/wechat-draft.md`、`article/publish-spec.json` 都在时才打包。预览 HTML 写到 `workspace/<projectId>/deliveries/self-media/wechat-preview.html`（`0600`，临时文件加 `rename`），不改 `artifacts/`。封面和正文图按 `artifacts/article`、`artifacts`、收件箱的顺序查找真实文件，拒绝符号链接和目录穿越。

完整成功使用 `project_events` 的 `self_media_delivered` / `self-media-delivered:<projectId>:success` 幂等键；再次调用返回 `replayed: true`，不再渲染或发布。旧版 `self-media-delivered:<projectId>` 的成功记录仍可重放。排版、渲染或微信失败各留一条独立失败事件，后续调用可重试；旧版占用原幂等键的失败记录也不阻断重试。若此前微信草稿已创建、但渲染失败，重试沿用该草稿回执，不再次创建草稿。错误只把公开代码写进事件和飞书回执（例如 `MEDIA_RENDER_FAILED`、`WECHAT_IP_NOT_WHITELISTED:<ipv4>`），已经是 `done` 的项目保持完成。事件和回执不含宿主绝对路径、AppSecret、AppId 或 access_token。

收件箱预处理把简报写成 `workspace/<projectId>/inputs/media-brief-<n>.md`（`0444`），缓存键是 `<repo>/data/media-cache/<sha256>.json`。同内容的第二个项目命中缓存，不再调用探针。配置 `CREWOS_MEDIA_FFMPEG_IMAGE` 时，ffprobe 与静音探测在该固定摘要镜像中以 rootless daemon、无网、只读挂载执行，不依赖 guest 宿主 FFmpeg；未配置镜像才使用宿主工具。镜像探测在 rootless daemon 内用映射为宿主普通用户的容器 UID 0 读取私有 inbox 文件，渲染仍以容器 UID 65534 执行。本钩子默认不注入 ASR 或视觉客户端，因此不会为了预处理去调用模型。

离线测试 `test/self-media-feishu-wiring.test.ts` 覆盖打包回执、失败后重试、成功后重放、微信未开启、`40164` 出口 IP、收件箱缓存与 `inbox:../` 拒绝，以及飞书线程 mock 里的完成回执。`crewos-resident` 上另以隔离候选实例和飞书测试群做过接线现场检查：真实 `/new` 创建项目、固定收件箱读取合成音视频、固定摘要镜像在 rootless 且无网的容器内探测与渲染、原线程收到仅含文本的回执；再次调用成功投递返回 `replayed: true`，未重新渲染。该完成项目的剪辑计划与公众号稿是操作员提供的受控测试产物，跳过了 Agent 内容生成；单独运行的本地模型项目未通过产物契约，因此此证据只证明本 PR 的接线，不代表自媒体团队端到端内容质量已经现场验收。项目与消息 ID、镜像和成片摘要见 PR 现场记录。
