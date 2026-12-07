1. 加载 media-package-audit。只读 brief、video、article 和当前输入，不改这些文件。
2. 将裁决写入 audit_report（audit/media-audit-verdict.md）。文件第一行只能是 VERDICT: PASS 或 VERDICT: BLOCK。
3. BLOCK 时逐条写出失败字段、对应产物路径和最小修复。PASS 时仍要列出已核对的路径：video/edit-plan.json、video/shot-list.md、article/wechat-draft.md、article/publish-spec.json。
4. 不宣称已经运行 ffmpeg、已经上传微信或已经创建草稿。离线封装尚未执行时，把这一点写明。
