# 自媒体内容生产包

本页记录 PR #115 的初版 `self-media-studio@0.1.0`：当时增加团队包、离线组装器与本机工作流测试，未修改工作流引擎。现行 `0.1.1` 的节点产物前置校验见[持久化工作流](../modules/08-durable-workflow.md#自媒体产物的节点校验)。

维护者要求自媒体场景直接复用开源技能 [wechat-article-publisher-skill](https://github.com/pengcong2020520/wechat-article-publisher-skill)，不另写一套公众号文风、视觉或草稿发布规则。

## 证据边界

这里的测试全部离线：

- 不调用飞书，不创建云文档。
- 不执行 ffmpeg，不拉取镜像，不启动 Docker。
- 不调用微信草稿接口，不读取本机微信或生图密钥。
- 上游技能里的 Python 上传和生图脚本没有随包放入。`SKILL.md` 仍按原文描述它们，但本包的产物停在可校验的 Markdown、JSON 和 argv。

因此本文不声称已经完成真实成片或真实草稿。

## 上游技能

本次放入的文件来自该仓库 `main` 的 `92ba8787276faf983371338f8ebcf93c322139d3`。`crews/self-media-studio/roles/wechat-writer/skills/wechat-article-publisher/` 保留上游 `SKILL.md` 和五份参考：

- `references/style-guide.md`
- `references/personal-logic-model.md`
- `references/deep-research-protocol.md`
- `references/themes.md`
- `references/publishing-pipeline.md`

正文仍包含四层卡、大纲门禁、初稿后的 Deep Research 反证审计、六套纯色胶囊、`author` 空字符串，以及先创建新草稿、成功后再删除同标题旧草稿。文件末尾只追加了 CrewOS 技能体检要求的四个标题，用来说明这些规则如何落到本包的两个产物上，没有改写前面的阶段。

包文件白名单和本体写入栅栏因此允许多一个 `skills/<skill>/references/*.md`。可执行脚本仍然被拒绝，避免把微信上传代码放进可安装包。

## 角色与关口

初版 `schemaVersion` 为 1，`id` 为 `self-media-studio`，`version` 为 `0.1.0`，`executionMode` 为 `active`。四个角色的运行时都是 `pi`。

| 角色 | 产物 |
| --- | --- |
| `content-strategist` | `brief/media-outline.md`、`brief/questions.json` |
| `video-editor` | `video/edit-plan.json`、`video/shot-list.md` |
| `wechat-writer` | `article/wechat-draft.md`、`article/publish-spec.json` |
| `content-auditor` | `audit/media-audit-verdict.md` |

流程是：拆解大纲 → 人工确认（驳回则重写大纲）→ 剪辑计划 → 公众号稿 → 审校。审校首行必须是 `VERDICT: PASS` 或 `VERDICT: BLOCK`。`BLOCK` 最多自动退回公众号稿两次，通过后进入发布确认。发布确认驳回时退回公众号稿，通过后结束。全部产物的 `syncFeishuDoc` 都是 `false`，所以发布确认不要求飞书文档回执。

大纲产物同时写公众号阶段 0/1 和短视频节奏。澄清题为 0 到 3 道单选题。

## 产物契约

`video/edit-plan.json` 是 `apps/server/src/media/edl-schema.ts` 的 EditPlan v1。模型只提交 JSON。路径必须相对，不能是 shell 命令。

`article/wechat-draft.md` 不放 H1，也不重复标题。第一段是 120 到 180 字的「本文摘要」。正文要能看出证据和反证，而不是把未核对的数字写成事实。

`article/publish-spec.json`：

| 字段 | 约束 |
| --- | --- |
| `schemaVersion` | `1` |
| `title` | 1 到 64 个码位 |
| `digest` | 1 到 120 个码位。这是草稿摘要，短于正文里的 120 到 180 字「本文摘要」 |
| `theme` | `gallery-white`、`mist-report`、`warm-paper`、`mono-margin`、`quiet-tech`、`dark-editorial` |
| `author` | 只能是空字符串 |
| `coverImage` | 宽 900，高 383 |
| `bodyImages` | 数组，每项宽 1200，高 800 |
| `replaceExistingByTitle` | 布尔值，省略时为 `true` |

标题、摘要、正文和最终 HTML 不得出现胶囊 id 或胶囊展示名。资源路径如果含有这些名字，也会因为被写进图片地址而失败。

## 离线组装器

`packageSelfMediaArtifacts` 按下面的顺序做纯函数组装：

1. 用 `validateEditPlan` 校验剪辑计划，再用 `compileFfmpegArgs` 生成 argv。ffmpeg 看到的目录固定是 `/inputs` 和 `/outputs`。
2. 用 `buildMediaSandboxDockerArgs` 生成 `docker run` argv。宿主目录分别只读挂到 `/inputs`、读写挂到 `/outputs`。镜像必须是 `name@sha256` 64 位摘要。argv 带 `--network=none`、`--read-only`、`--cap-drop=ALL` 和 `--user=65534:65534`。
3. 用 `renderWechatArticle` 按规格里的胶囊渲染内联 CSS。渲染器不允许空作者，因此组装器传入一个不进入草稿字段的标记，渲染后从署名段落删掉。`draftPayload.author` 仍是 `""`。
4. 用 `validateWechatArticle` 校验 HTML。`<style>`、`rgba`、渐变、阴影、重复的 H1，或泄漏的主题名都会失败关闭。
5. 返回 `{ editPlan, ffmpegArgv, dockerArgv, wechatHtml, wechatValidation, draftPayload }`。`replaceExistingByTitle: true` 时，`replacePolicy` 为 `create_then_delete_old_same_title`。本函数不发 HTTP。

`parseWechatPublishSpec` 单独校验发布规格，供调用方在组装前提前失败。
