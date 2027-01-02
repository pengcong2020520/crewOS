# 13-docker-manager · 受限计算与预览容器

## EDL v2 多轨渲染契约（C3）

`apps/server/src/media/edl-schema.ts` 保留 v1 的 `clips[]` 契约；v1 继续走原有逐片音画拼接。v2 用独立的 `sources`、一条 `audioTrack`、一到多条 `videoTracks`，成片固定为 9:16，默认 1080×1920、30 fps；编译器输出 H.264/AAC、`yuv420p`、`faststart` 的 ffmpeg 参数数组，不拼 shell 命令。当前调用方可用 `validateEditPlanV2` 校验 v2，再用 `compileFfmpegArgs` 编译；v2 必须顺序运行返回的逐段 `stageArgs`，先写入返回的 concat 清单，再运行最终 `renderArgs`。视频 stage 是固定帧数的 H.264 MP4，口播 stage 是固定采样数的 PCM WAV；最终命令按清单流式复制视频、一次编码整条 AAC。源画面／口播 stage 各只打开一个源；转场 stage 打开两个已渲染的画面 stage。它们均在固定 2 GiB／2 CPU、无网络的 rootless 容器里依次处理，不能让 20 组全分辨率滤镜同时驻留内存。stage 必须放在本机私有成片目录的临时子目录，失败或完成均清理，且任何 stage 失败即不得运行最终命令。现有 v1 入口保持原样，生产三版接线留给 C9。

| 字段 | 当前规则 |
| --- | --- |
| `sources[]` | 相对 ASCII 别名、素材类型、已探测时长／视频尺寸、逐素材隐私要求；源片段不得越过声明时长。需要遮挡的素材的 `path` 必须指向 C1 已遮挡的私有派生件，且附下述内容哈希绑定；没有可信本机证据时编译器拒绝。 |
| `audioTrack.segments[]` | 唯一主音轨；每段声明源入／出点与成片入／出点，等速、连续，从 0 覆盖成片。可从纯音频文件剪原声。`narrationSeamFadeMs` 默认 5 ms，可设 0–10 ms；每个拼接点两侧各在本段内作短淡出／淡入，保持段的 48 kHz 样本数和全片时长不变。 |
| `videoTracks[].segments[]` | 每段声明源入／出点与成片入／出点，等速；同轨不可重叠。跨轨重叠时，数组中靠后的轨道在重叠区可见。所有可见区间合起来必须覆盖成片。 |
| `videoHolds[]` | 只可填视频轨的空档，复制紧邻前一可见画面的末帧；未声明的画面空档报错，不能退回黑底。 |
| `fit` | 省略时为 `blur-pad`：将横屏源放大模糊作满屏背景，再把完整前景按比例居中；`crop` 要求 `crop` 静态源像素矩形或 `panZoom` 动态视窗，均须在声明尺寸内且接近 9:16。 |
| `panZoom` | 可用于两种 `fit`。`startRect`、`endRect` 是源像素中的视窗，均须在声明尺寸内、宽高比近似一致；`easing` 仅 `linear`／`ease-in-out`，默认线性。按段的全局 30 fps 帧号采样，从首帧到末帧到达两个关键帧；先转为 4:4:4，再用逐帧双线性透视采样，避免整数裁切位移抖动。`crop` 与 `panZoom` 同时声明时，`crop` 必须等于 `startRect`。 |
| `subjectBox` | 可选源坐标矩形；编译器逐帧映射到主画面，须完整留在 1080×1920 内且底边不低于 1440 px（底部 25% 预留给字幕）。转场引用的前后帧也分别受此约束；横向滑出会使保护框离开画面，因此 `slide-left` 邻接有保护框的段时拒绝。 |
| `transition` | 设在进入的可见视频段上，类型只允许 `dissolve`、`fade-through-black`、`slide-left`，显式 `durationFrames` 为 2–30；省略即硬切。N 帧转场覆盖前段末 `floor(N/2)` 帧与后段头 `ceil(N/2)` 帧：独立 stage 读取两边尾／头，边缘帧延展后混合；后段主体从已用于转场的头帧之后继续。后续边界、总帧数和原声时码不移动。过短片段、hold 边界或被高轨遮住的边界拒绝。 |
| `grade` | 固定滤镜预设 `neutral`（无变化）、`warm`（`eq=contrast=1.04:saturation=1.08`、`colorbalance=rs=0.03:gs=0.01:bs=-0.02`）、`cool`（`eq=contrast=1.03:saturation=1.04`、`colorbalance=rs=-0.02:gs=0.01:bs=0.03`）、`crisp`（`eq=contrast=1.10:saturation=1.05:brightness=-0.01`）。在该段的遮挡后画面及背景合成后执行；不读取外部 LUT。旧 `lut` 引用仍由编译器明确拒绝。 |
| `overlays[]` | 预留图片叠画的源、成片时段与 `x/y/w/h` 盒；校验几何和引用，但 C3 编译时明确报未实现，交 C6。 |

主音轨和视频轨各至多 64 段。成片时间先从全局零点量化到 30 fps 帧网格，每段按其全局起止帧分配整数帧；声明的毫秒时码不逐段向上取整，最终画面时长与主音轨均须落在成片声明时长的一帧内。hold 从上一可见段的实际末帧复制，不重新猜测源片帧率。源别名、ID、时码、轨数、片段数和时长均有上限；未知字段拒绝。转场 stage 只读取前后两个已经渲染的画面 stage，它们只读取经过 C1 绑定核验的遮挡后派生件；每个 stage 仍由原有非 root、只读根、无网络、2 GiB／2 CPU 摘要镜像沙箱执行。v2 的 `lut`、`coverFrameSec` 和 `overlays[]` 仍明确拒绝，封面／叠画交 C6。镜头和转场滤镜的选项以 [FFmpeg 滤镜文档](https://ffmpeg.org/ffmpeg-filters.html)为依据，最终能力以固定镜像内实测为准。

C1→C3 的最小绑定按 C1 已合并的 `mask-manifest-v1.json` 与 `mask-qc-v1.json` 原样字段定义，不 import C1 实现。EDL 的 `privacy.mask` 记录 `sourceSha256`、`derivativeSha256`、`manifestSha256`、`qcSha256` 四个 SHA-256；后两个分别是两份 JSON 文件的**原始字节**哈希。C1 manifest 的 `schemaVersion: 1`、`sourceSha256`、`mask: opaque-black` 与非空 `segments` 必须匹配；C1 QC 的 `schemaVersion: 1`、`status: PASS`、`derivativeSha256` 必须匹配。编译 v2 时，可信调用方另传本机输入目录、两份 C1 文件路径与独立账本中的 `ownerReviewStatus: APPROVED`；编译器读取普通文件、核对四个哈希及实际将挂载的输入文件字节哈希。C1 当前返回 `PENDING_OWNER_REVIEW`，C9 负责在负责人本机批准后提供可信审批记录、在不可变私有目录暂存并于实际执行前复核；模型写在 EDL 里的“已批准”文字不算授权。任一文件、哈希、PASS 状态或审批缺失即拒绝。C3 不生成遮挡像素，也不把原片、预览或证据发出本机；C6、C7 分别负责文字／封面和成片 QC。

2026-12-11 的 C3 harness：本轮 `npm test` 为 735 通过、0 失败、3 跳过；`npm run check`、`npm run check:clean-runtimes` 通过。另在本机 `crewos-resident` 的 rootless Docker 内，使用固定 `crewos/media-ffmpeg@sha256:4107eb0dedede2e0bc1b142f73a8f4fc061a58150527f98653263c23bba49c86` 镜像运行 `test/media-edl-v2.test.ts`，8 例全通过。除原有 10 秒不对齐切点与 6 fps hold 外，新增 60 秒实片：输入为临时生成的 MP3 和两段无声 1920×1080 视频，分别剪出 20 段口播、20 段 B-roll；各段及最终拼接都经 `--memory=2g --cpus=2 --network=none` 沙箱执行，全部退出码为 0。`ffprobe` 核对成片 1080×1920、30 fps、H.264/AAC、1800 帧及音画时长距声明 60 秒不超过一帧；`blackdetect` 未报告黑画区间。临时素材和 stage 均清理、不入仓库；该证据不涵盖首件私有素材、遮挡执行、飞书送达或三版生产链。

2026-12-11 的 C5 harness：在同一 Lima rootless daemon 与上述固定镜像内，使用临时合成的 2940×1672、1920×1080、1080×1920 三种无声输入及合成口播，各自作动态视窗，串联 `dissolve` 和 `slide-left`、固定调色。逐 stage 的沙箱仍是 2 GiB／2 CPU、只读根、无网、UID 65534；`ffprobe` 验出 1080×1920、30 fps、90 帧且音画相差不超过一帧，`blackdetect` 没有黑画区间，重渲染的 `framemd5` 完全相同。独立的 PCM 阶跃夹具验证 5 ms 接缝淡化把突变量从超过 15000 降到 500 以内，前后段仍各为 48000 帧采样。另以 20 段口播＋20 段全高清画面、19 个转场与动态视窗跑完 60 秒，产物 1800 帧、H.264/AAC、音画相差不超过一帧且无黑画区间；Docker 近十分钟 `oom` 事件为零。上述均为库与本机合成素材验证，不代表首件私有素材已渲染或飞书交付。

## 成片母带与自动质量门（C7）

宿主先核验遮挡批准与输出目录，再把待检成片复制到私有父目录下的只读输入。仅在需要遮挡重放时带入剪辑计划声明的源文件。容器无权看到同级无关素材和宿主审批记录，调用方目录权限始终保持不变。结束只导出报告及列在报告中的产物，保留失败诊断，清理临时音轨和重放结果。

`apps/server/src/media/video-qc.ts` 是独立的后渲染库入口；调用方交入 EDL v2、原始成片、预期口播、C1 manifest 的受信路径、固定 `media-ffmpeg@sha256` 镜像和必需门列表。它先在与渲染器相同的 rootless、非 root、无网络、只读根、受限 CPU／内存容器中执行两遍 `loudnorm`：第一遍保存 `input_i/input_lra/input_tp/input_thresh/target_offset`，第二遍按第一遍读数修正到 **-14 LUFS integrated、真峰值不高于 -2 dBTP**。输出使用 `-c:v copy`、AAC 48 kHz 和 `+faststart`，不重编码画面。报告保存原片、母带和审阅图的 SHA-256；报告本身不另存摘要。若母带或任何必需检查失败，产物不能交付。C9 负责实际调用与可恢复账本；此库不改渲染器或 EDL schema。

| 门 ID | 阈值与原始证据 | 例外 |
| --- | --- | --- |
| `spec` | ffprobe：1080×1920、H.264 `yuv420p`、恒定 30 fps、AAC 48 kHz、1:1 SAR、`moov` 在 `mdat` 前；容器时长距 EDL 目标 ≤0.10 秒。逐项保存探测值。 | 无。 |
| `av_sync` | 原始成片与母带后的音频、视频流时长差均 ≤1/30 秒；保存两次的流时长和差值。母带按 EDL 样本数收口，原片的不同步不会被修正结果掩盖。 | 无。 |
| `loudness` | 母带后 `ebur128=peak=true` 独立测得 integrated LUFS 在 -14±0.5，true peak ≤-2 dBTP；保存第一遍和最终原始读数。 | 无。 |
| `black` | `blackdetect`：亮度阈值 0.10，连续 ≥0.10 秒；任何未声明区间阻断。 | C5 `fade-through-black` 转场按进入段边界与 `durationFrames` 精确推导的转场帧区间；区间两端紧邻的黑帧也阻断。 |
| `freeze` | `freezedetect`：噪声阈值 -50 dB，连续 ≥0.50 秒；保存每段起止。 | `videoHolds[]` 中完全覆盖的静帧区间。 |
| `silence` | `silencedetect`：-40 dBFS、连续 ≥0.50 秒；保存每段起止。 | 当前 EDL v2 的音轨连续且无静音声明字段，故无豁免。 |
| `seam` | 每个 EDL 口播拼接点周围 ±5 ms 的 PCM 样本阶跃：绝对跳变 >0.15 满幅且 >附近样本差中位数 8 倍即阻断；保存每缝峰值、比值和时码。 | 只有真正的口播分段边界参与。 |
| `privacy` | 核对 C1 manifest／QC 原字节 SHA、派生件 SHA 并由宿主注入的 `approvalVerifier` 查验原片、派生件、manifest、QC 四份摘要绑定的负责人审批。单独声明 APPROVED 无效，缺失、拒绝或不匹配时在启动处理前停止，复渲染前重新校验。对含遮挡源的成片，在同一固定沙箱用当前 C5 编译器和已绑定素材重新执行 EDL，逐帧比较原始成片与复渲染片的解码帧哈希；任何帧不同都阻断并记录帧号／时码。源框经 crop／pan/zoom／blur-pad 前景映射后的局部不透明像素检查使用单次 RGB 帧流，每帧检查后丢弃；帧流裁至所有抽检框的最小外接矩形，宿主端缓冲最多一个 1080×1920 RGB 帧。hold 继承前帧，交叠转场由完整逐帧复渲染校验两侧来源。复渲染或映射不能执行为 `NOT_RUN`／总 `BLOCK`。 | 无。C1 的全源逐帧遮挡验收仍需独立通过；本门验证成片确由该遮挡派生件按 EDL 合成。 |
| `overlay` | EDL 每个 overlay 盒与 C6 提供的字幕实际像素盒必须位于 x∈[86.4,993.6]、y∈[230.4,1440] 的 1080×1920 安全区（左右 8%、顶部 12%、底部 25% 预留字幕）；逐盒保存坐标。调用方必须明确 `subtitlePolicy: none|required`，选择 `required` 却没有字幕盒为 `NOT_RUN`。 | 无。当前 EDL v2 尚无字幕盒字段，由 C6 的实际布局结果注入。 |
| `transcript` | 在同一沙箱从母带抽出临时 16 kHz 单声道 WAV，注入 `AsrTranscriber` 重转写最终音轨，随后删除 WAV；按中文字符／英文词序列对照预期口播，任何缺词或多词阻断，保留差异及可定位时码。 | 没配置 transcriber、没有预期文本或 ASR 失败为 `NOT_RUN`。 |

`requiredGates` 必须显式且完整列出上述十个门 ID；任何缺门配置都不能产生交付 `PASS`。只有十门全部为 `PASS`、母带与审阅图生成成功且工具版本可记录，总判决才是 `PASS`，`FAIL`／`NOT_RUN` 一律 `BLOCK`。每门 JSON 记录阈值、原始值、违规时码、适用的 EDL 例外和判决；报告有 schema 版本、工具版本、镜像摘要、输入／母带 SHA-256 与相对文件名，不含宿主绝对路径。每 2 秒生成联系表帧，且每个音画接缝导出全分辨率关键帧，供 C9/C11 和本机人工复核。所有 FFmpeg／ffprobe 调用必须复用 `buildMediaSandboxDockerArgs`；输出目录必须是空的普通目录，报告写入前核对所有生成文件为本地普通文件。生产转写由 C2 接线，本 PR 的 fake transcriber 只证明协议和失败语义，不代表真实中文 ASR 验收。

2026-12-11 C7 harness：在合并 C5 的主线后，`npm run check`、`npm run check:clean-runtimes` 通过；本机普通 `npm test` 为 765 通过、0 失败、8 跳过。将编译产物与测试复制到本机 `crewos-resident` 的 rootless Docker，以固定 `crewos/media-ffmpeg@sha256:4107eb0dedede2e0bc1b142f73a8f4fc061a58150527f98653263c23bba49c86` 跑完整短片 suite：33 种临时合成配置覆盖十门故障、C5 pan/zoom、横屏 blur-pad、hold、三种交叠转场、fade-through-black、紧邻转场两端的黑场及第 40 帧亮框泄漏，7 个测试通过。另跑 60 秒、60 个重复镜头、30 个逐帧移动遮挡框的实沙箱案例：1,800 帧均完成复渲染哈希比对与局部 RGB 检查，Node 进程峰值 RSS 为 108 MiB，低于 512 MiB 断言。每个故障只触发预期门；缺转写器和缺字幕盒为 `NOT_RUN`／总 `BLOCK`，缩减必需门列表在入口即拒绝。干净片的原始与母带视频流哈希相同，联系表存在、接缝 JPEG 为 1080×1920；测试临时媒体不进入仓库。这只证明合成片和 fake ASR，尚未验证首件私有素材、C2 生产转写或 C6 实际字幕盒。

## 模型网关网络模板（2026-12-05）

本轮把 Bifrost Compose 改为「Bifrost 只接 `model-internal`；出口记账件同时接 `model-internal` 与 `model-egress`」。前者标记 `internal: true`，Bifrost 没有默认网桥、公网出口或宿主机端口；真实供应商密钥只在出口记账件环境中，Bifrost 仅有内部令牌和自己的 setup token。出口记账件把私有 SQLite WAL 库放在独立持久卷，控制 API 仅发布宿主机回环端口并要求独立管理员令牌。未来模型容器只接 `model-internal`，不得同时接 `model-egress`、预览网络或默认可出网网络。现有计算沙箱与预览租约网络不在本 PR 迁移，也不把它们接到 Bifrost。

静态 Compose 检查只证明模板的网络、挂载和密钥声明；CI Docker 假上游集成还须从 Bifrost 容器内验证不能连接公网 IP、不能读取真实供应商密钥，并验证出口记账件能连接假上游。这些仅证明 CI 合成环境，不代表 guest/Lima 实际部署。本 PR 不启动或修改 `crewos-resident` 的常驻服务；真实网络路由、回环端口与卷权限在未来 guest 部署时另行验收。

PR #98 的双网模板检查是历史结果，不代表本轮单网拓扑。本轮[CI 合成容器门禁](https://github.com/pengcong2020520/crewOS/actions/runs/47535582263)已从 Bifrost 容器验证内部健康可达、公网 IP 不可达、环境没有供应商密钥；临时客户端仅加入内部网络，非流式和流式 Responses 均通过。这不等于 guest/Lima 现场网络验收。

状态：部分。本机 Linux 原生文件系统、双 UID/独立 rootless daemon、真实项目无网 Docker 研发与审计测试已验。当前项目终审后自动产生健康预览租约并回帖原话题；仅重建网关后，同一应用容器、网络、数据卷和到期时间保持，W-07 与外部页面读写同一数据。负责人 Web 停止后直接 HTTP 为 `404`，应用容器、加载器、卷和网络均已清理，项目 `done` 与费用保留。该网关重建不等于 daemon 故障恢复；自然到期、独立物理主机和跨主机恢复仍未验。早期隔离证据见 [PR16 飞书真实验收](../implementation/preview-feishu-live-acceptance-2026-12-01.md) 与 [PR13 编排验收](../implementation/preview-compose-acceptance.md)，本次现场证据见[预览与工坊记录](../archive/acceptance/2026-12-03-preview-studio-live.md)。

## Spec

### 自媒体单片渲染接线（PR #118）

工作流现在先用 EditPlan v1 与离线公众号组装器校验声明产物，再发布到下一节点。渲染入口仍复校同一计划，并由固定镜像探测实际成片；前置校验不等于媒体文件存在、原片时长足够或真实成片质量通过。

完成的 `self-media-studio` 项目须成对配置 `CREWOS_MEDIA_INBOX_DIR` 与 `CREWOS_MEDIA_FFMPEG_IMAGE=<name>@sha256:<digest>`，才从已发布的 v1 `video/edit-plan.json` 渲染**一条** `deliveries/self-media/outputs/final-video.mp4`；只设其中一项不启用飞书媒体钩子。素材 brief 的 ffprobe／静音探测也使用这张固定镜像，避免 guest 缺宿主工具时在工作流前失败。探测只挂载一份已验证源的临时副本，不暴露同目录其他素材；探测与渲染均使用 rootless daemon、非 root UID 65534、无网络、只读根、去权限和资源限额，渲染后由同镜像 `ffprobe` 校验。结果只在飞书文字回执中报告相对路径、尺寸、时长和字节数；微信发布由独立开关控制。

v1 EDL 每段需要音视频流。此接线不支持独立音频主轨配无声 B-roll、不生成三版、不上传 MP4，也不提供中文字体与字幕的成片质量验收。这些能力由后续媒体 PR 分别实现与验证。

- **来源**：[技术架构第 2.2 节](../source/02-CrewOS-技术架构与施工图深度拆解.md)；层级 L4，里程碑 M2，目标源码 `sandbox/docker-manager.ts`。
- **责任与外部契约**：经 socket proxy 控制无网计算容器和带 TTL 预览容器；非 root 用户、无特权挂载、Tar 流传文件。
- **依赖边界**：仅依赖协议层和已验收的上游模块；与飞书、模型、Docker 等外部系统的交互必须通过显式适配器。

### 计算源码可见性门禁

#### 交付与固定测试沙箱的路径契约

角色产物按团队包声明的相对路径交付。平台收集并校验产物后，将该节点暂存目录按声明的相对路径只读挂载为固定测试容器的 `/work`，并设 `workdir=/work`。因此同一产物在正式测试时位于 `/work/<relative>`，例如 `app/server.mjs` 为 `/work/app/server.mjs`，`tests/server.test.mjs` 为 `/work/tests/server.test.mjs`；测试容器不会创建任何运行时私有写入前缀（如 `/work/outputs`）的别名。测试文件应按自身位置用相对路径定位同批源码，例如从 `tests/server.test.mjs` 使用 `new URL('../app/server.mjs', import.meta.url)`；提交的源码或测试不能把某一运行时的写入前缀当作测试根目录。独立审计再次从已发布产物目录运行同一固定沙箱布局。

这条说明由共享角色上下文统一下发，不绑定具体运行时或适配器目录，Pi 与外部运行时使用同一契约文本，后续 Codex harness 可直接复用。原有无网、只读、非 root、固定 `node --test` 命令、产物校验及人工关口保持。P-0024 的历史失败与本次离线回归见[路径错配记录](../implementation/f3-p0024-sandbox-path-2026-12-05.md)。

业务服务解析全部准入群当前团队后，在任何模型请求和飞书连接之前，按实际团队的沙箱需要验证 `repoRoot/workspace` 对当前 Docker daemon 可见；纯文档团队不因默认团队需要 Docker 而被阻断；每次测试再验证实际源码目录，不能沿用另一个目录或上次 daemon 的成功结果。探针在该目录独占创建随机临时文件，以相同固定镜像、无网、非 root、只读源和资源限额执行固定 Node 内置模块脚本，比对随机内容的 SHA256；不执行用户源码或测试来证明挂载有效。探针限时、响应取消，退出后删除临时文件并清理异常容器。

若启动预检抛出 `SANDBOX_PREFLIGHT_TIMEOUT` 等硬失败，入口须依[优雅启停契约](02-graceful-lifecycle.md)结束失败进程，让常驻管理器随后重新尝试；不能留下已启动却未监听飞书与 Web 端口的空转进程。重启不改变本节的 Docker 必须可见及预检限时要求。

源码只使用 `--mount type=bind,...,readonly`，不允许缺源时自动造目录。[Docker 官方说明](https://docs.docker.com/engine/storage/bind-mounts/)明确 bind source 位于 daemon 主机，`--volume` 可能将缺失路径建为空目录，而默认 `--mount` 会拒绝缺失来源。宿主目录不可读、探针内容不符、daemon 不可达或探针超时均是基础设施硬失败，不作为业务测试失败交给模型反复重写；已经产生的模型用量仍须结算。正常源码测试仍按固定 `node --test`、20 秒上限及既有只读／无网／取消／诊断规则执行。

### 单片渲染的宿主文件边界

Docker 渲染与只读复核使用一次性私有目录。宿主只拷贝剪辑计划实际声明的素材，拒绝链接和非普通文件。容器的输入只读，写入区位于权限为 0700 的私有父目录下。仅挂载这两个子目录，宿主原有目录从开始到结束都保持原权限。ffprobe 核对视频通过后，逐文件原子替换固定名称的字幕和视频，拒绝目标链接。未通过的输出不会覆盖先前成片。成功或失败都清理本次临时目录。

## Plan / Tasks

1. 固定输入输出类型、失败语义和持久化字段，并补对应测试夹具。
2. 固定镜像 digest、资源限额、回收租约和审计。
3. 更新本页实测命令、环境和证据，再运行完整 `npm test` 回归。

### 预览与生产编排增量（PR13）

预览内容是模型生成的不可信代码。业务服务不得挂载宿主 Docker socket；每个预览租约使用独立的内部网络，只有预览容器与受信 `:4871` 网关接入。预览容器以固定镜像、非 root、只读根文件系统、去权限、CPU/内存/PID 限额运行。经固定、无网络的加载器把经过大小、路径和 SHA256 检查的产物写入专用具名卷；预览容器只读挂载。

网关按实际接收字节判断 POST 是否为空：仅无 `Content-Type` 且确实为零字节的动作请求可转发；非空请求仍须有受支持的类型，任意不受支持或空值类型均拒绝。不得仅凭 `Content-Length` 或 `Transfer-Encoding` 宣称请求为空；1 MiB 请求上限、来源校验与上游响应隔离保持。预览响应的 `frame-ancestors` 只允许配置的业务指挥台回环端口，默认 4870；该端口必须与业务 `CREWOS_CONSOLE_PORT` 一致，配置无效时拒绝启动，不能从请求的 Host/Origin 推导或放开任意本机端口。

启动前须从项目最终批准关口找到其之前同一项目、同一审计节点通过的沙箱回执，把当前全部发布源码字节与该回执的 `sourceHash` 重新比对；`app_server` 和 `app_html` 必须属于这组批准的源码。批准后任何文件更改都须拒绝预览，不能仅凭项目 `done` 和历史 `approve` 事件启动。

源码集合哈希使用带版本号的无歧义编码：先编码产物数量，再按声明顺序编码每个产物 ID 的字节长度、ID、内容字节长度和内容，结果写为 `v2:<sha256>`。审计、人工批准与预览读取必须调用同一实现。旧版不带版本号的 64 位哈希可能因相邻文件边界搬移而保持不变，预览一律拒绝旧审计回执；已有项目须重新审计并重新批准，不能把旧哈希静默当成新版证据。

网关用随机租约 ID 校验访问，租约到期或项目停止后回收容器、具名卷和网络。`docker-socket-proxy` 的 `POST=1` 可修改容器，`CONTAINERS=1` 还可暴露其他容器的环境变量与文件；因此代理必须仅连接专用的 rootless Docker daemon，不能指向业务主机共用 daemon。专用 socket 未配置时生产预览拒绝启动。

先实现独立源网关与租约校验，再接专用 daemon 上的容器启动、健康检查与回收。所有 Docker 创建参数由服务端固定，用户/模型只可提交经大小、路径与类型约束的交付产物；不能传镜像、挂载、网络、用户或任意命令。Compose 默认不提供宿主 socket 回退。启动脚本只能在 Linux daemon 所在主机或同一 Linux VM 内执行：CLI 连接路径必须也是 daemon 能挂载的同一个 Unix socket，macOS 上的 Lima 转发 socket 不能直接作为容器 bind source。非 Linux 入口在 Docker 操作前拒绝；脚本仍须验证 daemon 自报 rootless 且带专用标记。Lima 本机烟测要覆盖默认 HOME 挂载，改为仅挂载干净代码和必要的 `data/workspace`；该 VM 不证明生产独立 OS 账户或跨 VM SQLite WAL 安全。真实验收包含代理越权请求的负向测试、跨租约网络隔离和重启后的孤儿租约回收；仅通过静态配置检查不得宣称安全编排完成。

### 飞书终审触发预览（PR16）

[第 04 册](../source/04-CrewOS-角色本体规范与标杆团队包全量样板.md)把带 `releaseEvidence` 的终审关口定义为“沙箱预览上线与最终验收关口”，人审批准后执行幂等挂钩 `launch_leased_preview_container`；[第 01 册](../source/01-CrewOS-原型交互与组件拆解规范.md)的终审数据契约含 `preview_url`。实现保持信任边界：业务服务只记录飞书批准、只读预览事件并回帖，不持有 Docker 控制权；预览网关账户只读写共享库和读工作区，不持有飞书或模型凭据。

1. 网关进程每 10 秒按 `project_events.seq` 游标扫描新的 `gate_decision`。只有决定为 `approve`、节点是该项目锁定团队包中带 `releaseEvidence` 的关口、且是该节点最新决定时，才登记为待启动；项目须进入 `done`。每次批准以去重键 `preview-auto:<批准 seq>` 先写 `preview_auto_launch_started` 再调用既有 `launch`，因此进程崩溃或重启也最多自动尝试一次；失败写 `preview_auto_launch_failed` 和错误码，不自动重试，运维仍可手动 `launch`。
2. 只处理 30 分钟内的批准。首次部署或停机后不为历史项目批量拉起容器；过期批准直接放弃，需要时手动启动。
3. 业务服务每 5 秒按同样的 seq 游标读取 `preview_lease_healthy` 与 `preview_auto_launch_failed`，只处理本服务准入群且有话题根消息的项目。预览仍为 `healthy` 且未过期时，在原话题回帖预览地址与到期时间；失败时回帖错误码并说明交付文档不受影响。回帖使用由事件派生的稳定 36 位 `uuid`，成功后写去重事件 `preview-notice:<事件 seq>`；重启后不重复发送，已发送但未落库的极短窗口依靠飞书 `uuid` 去重。
4. 预览地址是 `http://<租约ID>.localhost:4871/`，只在部署网关的主机本机可访问；回帖须写明这一点，不能暗示公网可用。
5. 预览运行约定：容器根文件系统和源码卷只读，唯一可写处是 32 MB 的 `/tmp` tmpfs。服务端固定传入 `HOST=0.0.0.0`、`PORT=8080`、`CREWOS_DATA_DIR=/tmp/crewos-data`；团队包 0.2.3 起要求架构契约与研发实现读取这三项，未设置时回落到 `127.0.0.1:3000` 与 `app/data`，并至少用一个沙箱用例证明数据写入 `CREWOS_DATA_DIR`。不遵守约定的产物在预览里会健康检查超时或无法保存数据。预览数据随租约回收，不回写项目工作区。

harness 覆盖：批准后恰好启动一次、重启新实例不重复、批准早于 `done` 时等待项目完成、被后续打回取代的批准不启动、超窗批准不启动、启动失败只记一次；回帖覆盖健康租约只发一次、新实例不重发、过期或已释放租约不发、失败通知。真实验收须在飞书原话题点击终审卡后，由网关自动启动真实 rootless 预览容器，业务 Bot 在同一话题回帖可访问的地址，并在 W-07 看到同一租约。

### 负责人停止预览

预览释放与项目停止分开：完成项目保持 `done`，负责人可在已配对指挥台确认“停止预览”，或发送 `/preview stop P-0001`；项目话题内可省略编号。操作绑定真实负责人、准入群、项目、具体租约及请求 nonce，与现有控制动作共用权限和回执；不能把请求套用到后来启动的新租约。停止意图与操作回执同事务持久化，重放不增加释放任务，也不触发模型。

网关立即拒绝已有停止意图的租约访问，独立 worker 在原有串行 Docker 队列中核对负责人、群和控制回执后释放已验证标签的容器、加载器、卷及网络。资源释放失败保留任务并有界退避重试；进程中断的领取在租约到期后可恢复。只有实际释放成功才记完成并由业务 Bot 回帖原项目话题；失败通知说明回收尚未完成，不能把请求接受当作资源已经清空。

离线 harness 覆盖跨群与非负责人拒绝、nonce 重放和更改载荷、租约精确绑定、工作进程重启、部分资源失败重试、完成状态及费用不变、回帖去重和 Web 确认区取消/状态变化失效。真实项目中负责人已在配对 Web 确认停止，HTTP 拒访、租约 `released`、容器/卷/网络实际清理、项目与费用不变另有现场回执；这不替代自然到期与 daemon 故障恢复验收。

### 本机常驻 Linux 部署契约

本机现行运行环境为无宿主共享挂载的 Lima 客机 `crewos-resident`；业务与预览使用独立 UID、独立 rootless daemon，并在 Linux 原生 ext4 文件系统访问同一份 DB/WAL。预览网关只挂载必要的 `data/` 与只读 `workspace/`，不挂业务环境文件或任一用户 HOME。Mac 原消费者已停用，飞书应用由客机唯一消费者连接。

网关与业务使用一致的绝对 runtime 根目录，按 `crew_packs` 中项目锁定的精确 `(pack_id, version, pack_hash)` 读取正式快照并验证内容 hash。保持 rootless、专用 daemon 标签和 socket proxy 门禁；不能为适配 Mac 转发 socket 放宽校验。本机部署、正式快照只读授权及当前项目自动预览已实测，细节见[本机 Linux 常驻说明](../reference/resident-linux-runtime.md)与[现场记录](../archive/acceptance/2026-12-03-preview-studio-live.md)；不能据此推断多机部署、daemon 故障或自然到期已通过。

五角色 MVP 阶段先实现无网计算子集：固定本机镜像 digest，研发正式源码在只读 bind mount、非 root、无网络、限 CPU/内存/PID、无新增能力的容器中运行 `node --test`；沙箱非零退出阻断发布，审计复跑相同用例。之后独立 Linux 客机的预览容器、Socket Proxy 与当前常驻项目的预览/停止链已分别实测；本模块仍不包含 daemon 故障、自然到期或跨主机完整验收。

常驻进程的 macOS LaunchAgent 不继承交互式 shell 的 PATH；安装时须解析并传入 Docker CLI 绝对路径，真实联调需要从服务进程触发容器测试，不能只用终端 smoke 代替。

若测试进程超时且只留下失败用例标题，允许用相同只读、无网、非 root 限制执行一次 `node --test --test-force-exit` 诊断；该诊断只用于收集堆栈，不能把强制退出视为正式测试通过。错误证据应写入追加事件供研发重试读取。

MVP 的 Node 测试应在 20 秒内退出；超时要清理容器并留下完整诊断回执。飞书失败消息只列失败用例名称和超时标记，完整堆栈、HTML 与源码仍保留在事件账本，避免群里截取到无关的长尾文本。

完整 Web 应用切片的正式沙箱回执还须包含不少于 8 个独立通过的 Node 测试，覆盖正常提交、输入边界、幂等、权限、持久化及并发等契约面；单个笼统断言不得冒充覆盖。

用户 `/stop` 需终止正在运行的 Docker CLI 并强制回收对应测试容器；取消不同于超时，不运行强制退出诊断，不能用取消时的测试输出算 PASS。停止后不继续审计或发布产物。

### 容器内 HTTP 验收探针（F3）

`apps/server/src/eval/container-acceptance.ts` 实现 `npm run eval:probe`：在已批准的预览内部网络 `crewos-preview-net-<lease>` 中运行一次 `--rm` 探针容器，固定 `node@sha256` 镜像、只读根文件系统、非 root `65534:65534`、`--cap-drop ALL`、`no-new-privileges`、PID/内存/CPU 限额、无宿主挂载。探针只把 `AcceptanceSpec` 声明的请求转成原始响应，断言仍在宿主执行，容器内不运行应用代码或测试。缺少 `--approved-preview`、非预览网络、公网/凭据/带路径目标和未固定镜像均被拒绝；Docker CLI 必须是绝对路径。

宿主评估使用 `evaluateProbePhase`。对 204/205/304 这类不允许携带响应体的状态码，构造 `Response` 时必须传 `null` body，否则 `new Response(text, { status })` 会抛 `TypeError`，被误记为 `ACCEPTANCE_PROBE_FAILED`，把真实的 required 失败藏成 `unevaluable`。回归用例要求应用对 `DELETE` 返回 204 而题面要求 200 时，结果必须为 `failed` 且 `failedRequired` 含该检查，后续 `deleted` 等检查仍保留。

`restart` 阶段需要宿主提供受控重启；缺少时只把依赖重启的持久化项记 `unevaluable`，同阶段不依赖重启的 required 项继续执行，总体保持 `unevaluable`。预览的 tmpfs 数据目录不满足跨重启持久化。真实 guest rootless daemon 已用合成 fixture 烟测镜像/网络/非 root/只读/资源限制与清理；真实生成应用和真实预览网关网络仍未验收。

### 预览响应的浏览器权限

每个健康租约使用单独的 localhost 子域，与指挥台隔离。网关在转发请求前和发回内容前核对租约，已停止、已过期或核验失败时不再返回应用内容。仅该租约的 HTML 文档可运行脚本、提交表单并访问同源接口。浏览器按 HTTP 响应头执行 CSP，嵌入文档无法更改该响应头。新窗口、子框架、后台 Worker 和跨源连接不在授权范围内。

健康页、网关错误、图片、JSON 及其他非 HTML 响应采用无脚本和无同源授权的沙箱策略。网关拒绝 Service Worker 脚本申请，不允许租约结束后由后台脚本接管原地址。此约束与应用容器的网络隔离分别验收。

## Harness 验收

PR #118 的假执行器测试见 [`self-media-feishu-wiring.test.ts`](../../test/self-media-feishu-wiring.test.ts)；固定摘要镜像在 Lima 中 rootless、无网络真渲染及同镜像 ffprobe 的结果需要单独现场记录，不能由 argv 断言代替。

常驻 Linux 迁移标记的权限回归须独立于测试进程的 `umask`：公开负例在写入合成临时文件后显式设为 `0644`，再验证 `NOT_PRIVATE`；随后 `0600` 正例和符号链接负例保留。验证覆盖 `umask 022/077`，不得放宽生产读取门禁或修改真实标记／父目录权限来让测试通过。

可见性回归通过注入 Docker 命令执行适配器，验证成功回显、远端缺挂载、错误 canary、daemon 故障、超时与取消均正确分流；失败和取消后临时文件清理，用户测试未启动。启动预检失败须发生在模型请求和飞书连接之前；研发节点第一次模型请求前对实际 stageDir 预检，每次测试前再次验证实际源码，以覆盖启动后切团队或 daemon 改变。普通测试失败保留修复循环，基础设施错误只消费已发生的一次模型响应并立即结束，费用不丢。此离线适配器不证明真实 VM 挂载，实际 daemon 验收另记证据。

2026-12-03 在专用 Colima daemon 上实测候选预检：实际研发 stage 的随机文件与容器 SHA256 一致；未共享的临时目录返回 `SANDBOX_SOURCE_NOT_VISIBLE`；两种路径均无 canary 残留。该 VM 只追加共享常驻工作区的只读挂载，未扩大到用户目录。普通业务测试的连接错误仍属测试失败；主测试与诊断均超时时分别回收两个容器。此结果不替代生成项目的正式测试或生产预览验收。

沙箱内无法联网/提权/读宿主敏感目录；任务超时回收；重启清理僵尸预览；产物 UID/GID 正确。预览启动要覆盖最终批准后源码被修改、源码不属于批准清单、审计回执不属于该关口的拒绝路径，并验证未修改源码可启动。另需用两个不同的服务/HTML 文件组合证明旧式拼接哈希相同、新版哈希不同，批准后实施该边界搬移必须拒绝。

备份恢复故障注入须用 SQLite 快照重开进程：若备份里仍是 `healthy` 的租约而专用 daemon 上已无对应容器，启动扫描要把租约释放、网关拒绝访问，并把该项计入清理数，供运维判断恢复动作确实发生。模拟 Docker 缺失只能证明状态机和计数；实际 daemon、网络和卷回收须另验。

W-07 早期浏览器 harness 使用全新合成数据库、有效租约和本地 HTTP 上游，在独立无用户资料的真实浏览器进程中打开实际指挥台：确认 iframe 的独立 `*.localhost:4871` 源已执行脚本，父子页面不能互读 DOM，CSP 拦截外部连接，网关剥离上游 Cookie；两个租约在同一浏览器资料中不能共享 `localStorage`。当前真实容器项目又在 W-07 与外部页面完成同租约交互和共享数据核对；该结果不替代 daemon 故障或自然到期验收。

**完成判定**：以上断言有自动化测试或真实环境日志/产物证据；后续模块回归通过；本页状态才可改为完成。

Linux 常驻预览读取正式快照时，以 `crew_packs` 的 `(pack_id, version, pack_hash)` 登记路径为准；目录必须位于本运行根的 `data/pack-snapshots/`，内容、版本与 hash 必须再次匹配，不得退回已变更的 canonical 包。Compose 将原生运行根的 data/workspace 挂到相同绝对路径，保持 SQLite 中的快照引用；镜像入口使用绝对构建路径。

新快照的私有权限不能依靠 default ACL 自动分享。部署显式设置 `CREWOS_PREVIEW_READER_UID` 时，仅 Linux 可以在完成快照内容核验后、登记前，通过固定 `setfacl` 给独立 UID 授予该快照 `rX`、快照祖先 `--x`；不得给 `.env`、原始 `crews/` 或快照写权限。未配置保留原权限；UID、目录、符号链接或 ACL 失败均拒绝登记。候选部署、切换和回滚见[本机 Linux 常驻说明](../reference/resident-linux-runtime.md)，真实上线结论须另附当前验收证据。
