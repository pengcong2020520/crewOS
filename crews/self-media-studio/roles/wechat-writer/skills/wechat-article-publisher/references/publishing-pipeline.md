# 公众号视觉、排版与发布管线

只在用户确认完稿后读取本文件。内容阶段不得提前上传素材或创建草稿。

## 一、生图链路

封面和正文图统一按以下顺序执行：

1. `gpt-image-2`
2. StepFun `step-image-edit-2`
3. HTML/Playwright

用户明确要求必须用某个模型验收时，不得静默降级。

### 1.1 gpt-image-2

查找脚本：

```bash
find ./.agents/skills ~/.claude/skills ~/.codex/skills ~/.agents/skills \
  -path "*/gpt-image-2/scripts/gen.sh" -print -quit 2>/dev/null
```

未安装时可尝试一次：

```bash
npx skills add https://github.com/agentspace-so/agent-skills --skill gpt-image-2
```

执行：

```bash
/bin/bash /absolute/path/to/gen.sh \
  --prompt "提示词" \
  --out /absolute/path/to/output.png \
  --timeout-sec 300
```

前台同步执行。若 Codex CLI 报模型版本不兼容，先执行：

```bash
codex --version
brew info codex --json=v2
brew upgrade --cask codex
```

不要把 Skill 硬编码到桌面应用内部的 alpha CLI 路径。

成功标准：

- 退出码为 0；
- 文件存在且非空；
- 人工预览后主题正确、中文可读、无裁切；
- 封面最终为 900×383；
- 正文图最终为 1200×800。

正文图提示词必须包含：文章标题、章节位置、图类型、核心论点、视觉参数、中文可读、无二维码/水印/Logo。

封面提示词必须包含：6—10 字主标题、副标题、一个反常规主题锚点、一个材质/光影/空间记忆点、中央安全区和缩略图可读要求。

### 1.2 StepFun

先检查：

```bash
python3 scripts/generate_step_image.py --check-env
```

若缺少 `STEP_API_KEY`，告知用户仅使用自己的 StepFun Key：

```bash
export STEP_API_KEY="your_stepfun_api_key"
```

固定参数：

- Base URL：`https://api.stepfun.com/step_plan/v1`
- Model：`step-image-edit-2`
- `response_format=b64_json`
- `cfg_scale=1.0`
- `steps=8`
- `text_mode=true`

提示词不超过 512 字。预览发现中文错字、伪二维码或裁切时重试一次，仍失败再降级。

### 1.3 HTML/Playwright

生成独立 HTML：

- 正文图 1200×800；
- 封面 900×383；
- 使用系统中文字体；
- 图片内部可用渐变、阴影和圆角；
- 信息层级为标题、主体结构、底部结论。

截图：

```bash
npx playwright install chromium
npx playwright screenshot \
  --viewport-size="1200,800" \
  --wait-for-timeout=2000 \
  "file:///absolute/path.html" \
  "/absolute/path.png"
```

## 二、微信 HTML

只使用内联 `style`。禁止：

- `<style>`
- 伪元素
- 定位
- 渐变
- 阴影
- 圆角
- `rgba`

正文不得出现文章标题或 H1。第一屏直接显示 120—180 字“本文摘要”。

根据内容使用 2—3 类组件：

- 章节标题徽章
- 架构卡片
- 通用分点卡片
- 步骤卡片
- 双栏对比
- 分级判断卡片
- 信息/警告/建议盒子

不要连续堆满卡片。组件服务推理链，不机械美化列表。

Emoji 使用真实 UTF-8 字符，不使用 HTML 数字实体。

最终检查所有背景色与文字色组合，尤其是 badge、表头、提示盒、链接和页脚。

## 三、微信素材接口

正文图片：

```http
POST https://api.weixin.qq.com/cgi-bin/media/uploadimg?access_token=TOKEN
```

封面：

```http
POST https://api.weixin.qq.com/cgi-bin/material/add_material?access_token=TOKEN&type=image
```

正文中的 `[IMG:type]...[/IMG]` 必须在创建草稿前替换为微信 CDN `<img>`。

## 四、草稿创建

字段：

| 字段 | 要求 |
| --- | --- |
| `title` | 不超过 64 字符，不加视觉主题后缀 |
| `author` | 空字符串 |
| `digest` | 不超过 120 字符 |
| `content` | 微信白名单 HTML |
| `thumb_media_id` | 封面素材 ID |

所有 JSON 使用：

```python
json.dumps(payload, ensure_ascii=False).encode("utf-8")
```

创建顺序：

1. 查询草稿列表，动态识别同标题旧草稿；
2. 上传正文图和封面；
3. 创建新草稿；
4. 确认返回新 `media_id`；
5. 再删除旧草稿；
6. 删除失败只记录，不回滚新草稿。

禁止硬编码旧草稿 ID。

## 五、常见故障

| 故障 | 处理 |
| --- | --- |
| `invalid ip ... not in whitelist` | 报告当前出口 IP，等待用户加入公众号白名单 |
| `gpt-image-2` 模型版本不兼容 | 升级实际 PATH 命中的 Codex CLI，再实图验证 |
| `gpt-image-2` 无图片 payload | 检查登录、权益、版本；再进入 StepFun |
| StepFun 鉴权失败 | 检查用户自己的 Key 和 Step Plan URL |
| Playwright 无 Chromium | `npx playwright install chromium` |
| 正文图不显示 | 检查是否误用了封面素材接口 |
| 中文字段超限 | 检查 `ensure_ascii=False` |
| `[IMG]` 原样显示 | 在最终 HTML 做跨标签替换 |
| 主题名出现在标题/页脚 | 创建草稿前清除所有内部视觉名称 |
