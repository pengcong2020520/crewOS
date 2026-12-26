# 在后台用测试用户执行飞书现场指令

这条测试入口通过飞书官方消息 API 发送**测试用户本人**的群消息和话题回复。它适合 CrewOS 的 `/status`、`/new`、`/approve 编号`、`/reject 编号`、`/retry 编号` 文本链路：命令在后台运行，不需要反复切到飞书窗口。卡片的实际显示、点击和文档外观仍需单独做 UI 验收。

## 一次性准备

1. 在个人测试租户使用与 CrewOS 业务应用同一开发者名下的测试应用。启用机器人能力，让应用及被授权测试用户都能访问**个人测试群**。在开发者后台申请 `im:message`、`im:message.send_as_user`、`im:message.group_msg:get_as_user` 和 `offline_access`，注册 `http://127.0.0.1:8765/callback` 为 OAuth 回调地址，然后发布生效。飞书的[发消息接口](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US)要求前两项权限才能以用户身份发送；[读取群消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/list)需要第三项，CLI 用它确认话题父消息属于测试群；[刷新用户凭证](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/refresh-user-access-token-v3)还需要 `offline_access`。
2. 在**仓库外**的受保护环境文件里设置下列四项，并把文件权限设为 `0600`。`CREWOS_FEISHU_TEST_OWNER_UNION_ID` 是该测试用户在 CrewOS 业务应用入站事件中的 `union_id`；不同开发者名下的应用可能得到不同的 `union_id`，必须先核对。不要把环境文件、App Secret 或令牌提交到仓库。

   ```dotenv
   CREWOS_FEISHU_TEST_APP_ID=cli_...
   CREWOS_FEISHU_TEST_APP_SECRET=...
   CREWOS_FEISHU_TEST_OWNER_UNION_ID=on_...
   CREWOS_FEISHU_TEST_CHAT_ID=oc_...
   ```

3. 从仓库根目录运行登录命令。它只打印授权链接并在本机回环地址等候三十分钟，**不会自行打开或切换浏览器**。测试用户自行打开链接、确认一次授权即可；CLI 验证授权范围和 `union_id` 后，把用户令牌存入 `~/.config/crewos/feishu-user-test.json`，文件权限为 `0600`。令牌可自动刷新，App Secret 仍只从进程环境读取。

   换取和刷新用户令牌使用飞书文档中的 v2 OAuth token 接口。个人测试租户现场遇到 v3 对有效 PKCE 返回 `20049`；[飞书官方 SDK 仓库的复现记录](https://github.com/larksuite/oapi-sdk-go/issues/230)报告相同现象及 v2 成功的对照。授权码一次性使用；遇到该错误须重新发起授权。

   ```bash
   node --env-file=/绝对路径/feishu-test.env scripts/feishu-user-test.mjs login
   node --env-file=/绝对路径/feishu-test.env scripts/feishu-user-test.mjs whoami
   ```

## 验证后发送

先用相同环境文件运行 `status`。它只读本地文件，不触发续期。只有应用、用户、权限匹配且访问令牌剩余有效期超过两分钟时，才会显示 `authenticated: true`。平台仍可能撤销授权，发送前应以在线 `whoami` 为准。

| state | 下一步 |
| --- | --- |
| `ready` | 用 `whoami` 确认身份 |
| `refresh_required` | 用 `whoami` 触发刷新并验证身份 |
| `login_required` | 重新登录 |
| `configuration_missing` | 检查应用、预期用户和刷新所需的环境变量 |
| `app_mismatch`、`owner_mismatch` | 检查测试用户与应用，避免混用不同租户的凭据 |
| `scopes_missing` | 补齐权限后重新授权 |

用 `whoami` 核对测试用户的 `union_id`，再在个人测试群发送零模型费用的 `/status`。CLI 应返回 `messageId`、目标群、`senderType=user` 和 `senderVerified=true`；随后以官方消息接口读回同一消息及 Bot 回帖，并核对 CrewOS 常驻入站日志。若接口已返回消息 ID 但发送者未验证，CLI 会保留该 ID 并以退出码 2 结束；先按 ID 核对，不能盲目重发。**只有身份、群、入站与回帖全部匹配，才运行付费项目 Case。**

```bash
node --env-file=/绝对路径/feishu-test.env scripts/feishu-user-test.mjs send --text /status
node --env-file=/绝对路径/feishu-test.env scripts/feishu-user-test.mjs reply --parent-id om_... --text-file /绝对路径/gate-decision.txt
```

`reply` 只接受 `om_...` 父消息 ID；关口文件写明确项目编号，例如 `/approve P-0026 access_policy=B`。发送仅限环境文件指定的测试群。CLI 不输出消息正文、访问令牌或 App Secret；`status` 可查看令牌有效期，`logout` 可删除本地令牌。

Mac 锁屏时 API 调用仍可在后台运行，但系统睡眠会暂停本机任务。长时间现场运行可把执行器放在持续在线的主机；在本机运行时可用 `caffeinate -i` 防止任务期间空闲睡眠，同时保留锁屏。[个人测试租户实测](../archive/acceptance/2026-12-05-feishu-user-cli-live.md)已覆盖 OAuth、用户身份发送 `/status`、CrewOS 入站与 Bot 同消息回帖读回；项目话题内的关口命令、卡片点击和付费链尚未由此验证。
