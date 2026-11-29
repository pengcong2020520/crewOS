# M1 离线内核 harness 验收记录

日期：2026-11-29。范围仅覆盖离线 harness，不代表 M1 生产验收完成。

## 执行

```text
npm test    → 8 个测试通过，0 失败
npm run demo → waiting_gate → queued → done
```

## 已证明的行为

- 同群同话题重复入站返回同一个项目；SQLite 书签、关口状态和正式产物可跨进程重启读取。
- 未授权人不能批准关口或停止项目；打回清除上一步书签并重算。
- 单步预算超限暂停项目，不写完成书签，也不发布正式产物。
- 运行中团队包 hash 改变时拒绝续跑；路径穿越和符号链接写入被拒。
- `/status`、`/budget`、`/stop` 在本地 SQLite/control 路径处理，不触发角色执行器。
- Heavy 车道并发槽保持 3 个上限。

## 尚未满足的 M1 验收

真实飞书双 Bot / 话题回调、OpenClaw Gateway、CC Switch、`pi-durable` SDK、真实模型用量、OS 级角色隔离、多实例执行领取、25 秒优雅停机均待实现。离线 harness 的完成状态不能替代这些验收。
