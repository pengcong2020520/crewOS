# 2026-11-30 · 管家告警与热修待发布审批实测

## 隔离对象

在全新私有目录 `/private/tmp/crewos-hotfix-live-20261130-v2/` 复制仓库内 `fullstack-product-crew` 作只读预像，并用独立 SQLite 库建立一个合成 `failed` 项目。`IncidentHealer.report` 生成 P1 合成告警，`HotfixApproval.propose` 只记录向 `evals/promptfooconfig.yaml` 新增一条合成回归题的提案；没有修改源包文件。管理员应用只允许「CrewOS 管家隔离联调」群，主业务 LaunchAgent 保持运行。此测试没有真实生产故障、模型评测、补丁发布或项目续跑。

## 首次真实投递暴露的字段错误

旧版 `AdminIncidentPump` 把 SHA-256 的 64 字符十六进制串直接作为飞书发送消息的 `uuid`。首次候选长连接已就绪，但飞书 `im.v1.message.create` 返回 `99992402 field validation failed`，具体 `field_violations` 为 `uuid: the max len is 50`。隔离库留下 `incident_send_pending`，没有收到告警卡；服务停止后保留该库供失败证据核对。修复改为从同一告警版本幂等键生成稳定 36 字符 UUID；旧 64 字符待发记录仍停在人工核对状态，不会自动更换键重发，以免未知远端结果造成重复。

合成飞书上限回归会拒绝 64 字符键并接受新键；重启模拟仍复用新键。修复后的 `f711f65` 本地 `npm test` 261/261、`npm run check`、GitHub package/test/test 3/3 通过。测试签名和凭据未写入仓库。

## 第二次真实飞书审批

新隔离库中合成项目 `535ee17c-f273-471d-baa8-a047d1b178ea` 保持 `failed`，原包哈希为 `4d6980c5bbc523b189d154fa9b5e8a024fc31a15d4a47c3084884d2431207f0f`，告警指纹为 `9b3f2db4b7c6273e`。先停旧管理员候选，再启动唯一管理员长连接；主业务服务继续运行。新 UUID 的真实飞书发送成功，库中告警卡 `om_x100b7ffbfadc4ca0c0ebad46fdf6d62` 与 `incident_notice` 回执已记录。

负责人在该告警原话题结构化 @管理员发送 `/incident review 9b3f2db4b7c6273e`。回到同话题的审阅卡 `om_x100b7ffb874e54a8de6ee01accf0b22` 展示原包、受影响项目、合成诊断、回归题和文件差异，并明确批准只进入待评测发布队列。点击前只读核对：审批状态 `open`、一次性 token 的哈希已绑定该卡与原操作者/群；项目仍失败，包与 eval 文件 SHA 均与预像相同，批准回执为 0。

负责人只点击一次「批准进入评测发布队列」，同话题收到“热修审批已记录；补丁等待独立评测和不可变版本发布，受阻项目尚未续跑”。库中告警只转为 `approved_pending_release`，审批记录恰一条且为 `used`，`hotfix_approved` 回执恰一条。合成项目继续 `failed`、费用 0、包哈希未变；源包和 eval 文件 SHA 未变，模型执行事件、本体审计提交、Forge 发布会话均为 0，也没有新的 `.crew.zip`。飞书只读消息接口返回审阅卡 `updated=true`，当前渲染内容已无批准按钮；`user_card_content` 返回最初发卡 JSON，不能用来判断更新结果。隔离候选随后停止，主业务服务仍运行。

## 结论与剩余边界

真实飞书已验证管理员告警卡投递、原话题审阅、一次性批准及“只记录待评测发布”的失败关闭边界。尚未实现或验收的是自动诊断、隔离补丁评测、不可变新版本发布、现有项目显式重绑定及续跑；管理员独立 LaunchAgent 还需在 PR 合并后从主工作目录安装并做单消费者/重启验收。
