# 2026-12-02 · 固定 Codex ACP 真实离线初始化

## 环境与范围

在本机 macOS、Node.js 24.17.0 和独立 `pr13-live-resume` 工作树运行固定 `@agentclientprotocol/sdk@2.12.0`、`@agentclientprotocol/codex-acp@2.12.1` 与其匹配的原生 Codex 依赖。临时 staging 均位于被 Git 忽略的 `data/acp-*`；子进程仅有 staging 内的 HOME、CODEX_HOME、TMPDIR 与固定配置，没有模型密钥、飞书凭据或宿主 ChatGPT 登录资料。profile 默认拒绝网络。

## 故障与最小修复

原 profile 下，无凭据 ACP 协议夹具成功，真实固定 ACP 在 `initialize` 时失败。限长内存诊断显示，其 bundled Codex app-server 在约 38 毫秒内退出码为 1，错误为 `Operation not permitted (os error 1)`。本机内核的对应拒绝记录指向 `/etc` 的 `file-read-metadata`，因此不是握手时限耗尽或模型认证失败。

私有离线对照只增加字面路径 `/etc` 的元数据规则后，真实 ACP `initialize` 返回协议版本 1。只允许 `/private/etc` 元数据仍失败。最终代码只增加 `(allow file-read-metadata (literal "/etc"))`；没有放行目录枚举、子路径内容、网络或宿主认证目录。

## 复现与结果

运行 `npm run build`，依次执行 `node scripts/acp-offline-preflight.mjs --fixture` 和 `node scripts/acp-offline-preflight.mjs`，两者均输出 `outcome: pass`、`protocolVersion: 1`、`auth: none`、`modelRequests: 0`。预检在请求初始化前验证：staging 可读写，宿主/同级文件与符号链接读写拒绝，派生进程读取宿主拒绝，回环网络拒绝；另验 `/etc` 元数据可查询，但 `/etc` 目录枚举和 `/etc/hosts` 内容读取拒绝。

`test/acp-offline-preflight.test.ts` 在 macOS 上调用同一真实固定代理预检，独立于协议夹具；其他平台跳过该 macOS 专项。定向 ACP 回归 10/10，完整 `npm test` 343/343、`npm run check` 与 `git diff --check` 通过。

这次只关闭真实固定代理的无凭据离线初始化缺口。线上入口和 `prepareMacAcpSandbox` 仍返回 `ACP_ONLINE_SANDBOX_UNVERIFIED`；真实认证、受控模型出站、在线取消/计费与飞书 ACP 业务链均未验收。初始化不包含模型请求，也不代表完整 ACP 可投入常驻生产。
