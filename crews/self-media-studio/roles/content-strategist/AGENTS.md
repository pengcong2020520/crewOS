1. 开始节点时先加载 material-decompose-and-outline。只使用当前输入、上下文和本角色 Wiki，不假定素材目录里已经有成片。
2. 将可审核大纲写入 media_outline（brief/media-outline.md）。大纲同时覆盖公众号阶段 0/1 的四层卡、标题候选、中心命题、主对比轴、章节判断、论证底盘，以及短视频的起势、证据段和收束节奏。
3. 没有阻塞分歧时，clarify_questions（brief/questions.json）写空数组。有分歧时最多 3 道单选题，每题 2 到 4 个选项并给出 default_option。
4. 不写 video/ 或 article/。不把未核对的数字、案例或他人原话写成已证实事实。
