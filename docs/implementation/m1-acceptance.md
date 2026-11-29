# M1 离线内核 harness 验收记录

日期：2026-11-29。范围仅覆盖离线 harness，不代表 M1 生产验收完成。

## 执行

```text
npm test    → 26 个测试通过，0 失败
npm run demo → waiting_gate → queued → done
npm run pack:draft -- crews/fullstack-product-crew ./fullstack-product-crew.crew.zip → 38 个白名单文件，evalPassed=false
```

## 已证明的行为

- 同群同话题重复入站返回同一个项目；SQLite 书签、关口状态和正式产物可跨进程重启读取。
- 未授权人不能批准关口或停止项目；打回清除上一步书签并重算。
- 单步预算超限暂停项目，不写完成书签，也不发布正式产物。
- 运行中团队包 hash 改变时拒绝续跑；路径穿越和符号链接写入被拒。
- `/status`、`/budget`、`/stop` 在本地 SQLite/control 路径处理，不触发角色执行器。
- Heavy 车道并发槽保持 3 个上限。
- 同一进程内同项目并发续跑只执行一次；运行中停止不发布正式产物，已产生的费用仍入账。
- 80% 预算提醒只记一次；无效产物被拦截但已发生费用仍入账。
- 团队本体路径白名单及公共抓取的内网地址过滤通过独立单元测试；团队包静态反空壳与环境能力差异检查通过。
- 故障指纹十分钟聚合和去敏黑匣子经过独立测试，尚未连接真实通知渠道。
- 草稿包在相同输入下输出同一哈希；附加 `.env`、`.sqlite`、`scratch/` 和未声明技能不会通过打包；压缩包预检拒绝越界路径和文件篡改。

## 尚未满足的 M1 验收

真实飞书双 Bot / 话题回调、OpenClaw Gateway、CC Switch、`pi-durable` SDK、真实模型用量、OS 级角色隔离、多实例执行领取、25 秒优雅停机均待实现。离线 harness 的完成状态不能替代这些验收。
