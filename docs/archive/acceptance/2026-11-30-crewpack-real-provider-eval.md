# CrewPack 真实模型发布链路预检（2026-11-30）

在独立临时目录复制 `mvp-fullstack-crew@0.2.1`，补充五道 Promptfoo 题目与宿主能力文件，没有修改常驻服务正在使用的规范团队包。使用仓库内精确锁定的 `promptfoo@0.126.0`，通过当前已验证的 Anthropic Messages 兼容端点和 `MODEL_BASE_URL/MODEL_API_KEY/MODEL_NAME` 请求真实网络模型。正式 `eval` 运行五题，返回 `passed: 5`，签发的报告绑定包内容 SHA256 `62006dcf…e850b8`、评测配置 SHA256、provider ID 和题目类别；报告不含密钥、题目响应或原始请求。

使用同一报告两次打正式包可得到相同 ZIP 字节；本次压缩包 SHA256 为 `738ce0df…2b71cc1`，lock 为 `evalPassed:true`。`crewpack doctor` 对该包及测试宿主能力返回 `ok:true`、无 issues，`crewpack install` 在独立临时 `crews/` 目录安装 `mvp-fullstack-crew@0.2.1` 成功。该过程未连接飞书长连接，也未切换线上群的默认团队。

把同一路径收敛为仓库脚本后，又以 `node --env-file=<本机密钥文件> scripts/crewpack-live-preflight.mjs` 从全新临时目录完整重跑。脚本返回 `crewpack_live_preflight_passed`、`passed:5`、`doctorReady:true`、已安装 `mvp-fullstack-crew@0.2.1`；包内容 SHA256 为 `15075811…8830b83`，正式 ZIP SHA256 为 `89c96229…989172`。运行点的本地时间为 2026-11-30，报告时间字段采用 UTC。脚本及其题目配置在仓库中，可用 `npm run crewpack:preflight` 复现；该命令需要本机 `.env.local` 的真实模型凭据。

离线门禁测试与安装写后哈希核对补齐后，脚本再次从全新临时目录通过：五题全绿、`doctorReady:true`、安装成功；此轮 ZIP SHA256 为 `699321ef…890cae`。两轮包内容 hash 一致，ZIP hash 因报告签发时间不同而变化。

预检中先发现测试用例的正则转义错误，导致真实 provider 已返回正确单词但断言不通过；修正题目后又有一次非全绿运行。两次均没有签发报告，最后一次全绿才完成发布。这说明门禁确实按逐题结果阻止失败运行。测试中的模型问题较短，只验证真实 provider 接通、格式/拒绝/越权类别以及 CLI 发布链路；不等于五角色 CrewOS 工作流、飞书交互或 Docker 能力的端到端评测。
