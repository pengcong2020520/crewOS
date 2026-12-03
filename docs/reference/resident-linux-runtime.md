# CrewOS 本机 Linux 常驻部署与切换说明（候选）

> 本文区分**已实现事实**与**候选设计（尚未验收）**；当前未完成全链路真实验收，运行状态须以实测为准，不得将候选方案描述为已上线。

## 1. 现状与拓扑边界

**已实现前置条件**
- 原 macOS 通过业务与 admin 两个 LaunchAgent 常驻，共用同一 `data/crewos.sqlite` 与 `workspace`；现有两个 Colima daemon 为 rootful，不满足预览隔离门禁。
- 仓库已具备 preview compose 的 Linux 入口、专用 rootless 与 daemon label `crewos.preview.dedicated=true` 校验，以及仅限网关使用的 socket proxy。
- 预览网关仅挂载 `data`（可写）与 `workspace`（只读），不挂载 `.env` 或用户 home；预览容器强制固定 image digest、非 root、只读文件系统、无外网、独立网络、临时卷与 30 分钟租约。
- 自动启动器监听最终交付门禁的 `approve`，并等待项目 `done`，历史超过 30 分钟不拉起，且每次 `approve` 仅尝试一次。

**候选 VM 与隔离拓扑（待验证）**
- 宿主机运行 Lima 2.1.4 实例 `crewos-resident`（Ubuntu 26.04 aarch64，4 CPU / 6 GB / 40 GB，`mounts: []`），完全禁用宿主机挂载。
- Guest 使用与 Mac 相同的**绝对项目路径**置于 Linux 原生文件系统（nativeFS），以维持 DB 内既有的目录路径引用。
- **双账户隔离**（基于 [Docker Rootless userns/uidmap](https://docs.docker.com/engine/security/rootless/)）：
  - 默认业务账户 `uid 501`：运行业务与 admin 的 `systemd --user` units，并拥有独立的 rootless Docker 用于研发与审计。
  - 独立账户 `crewpreview`：仅运行专用 rootless Docker 承载 preview compose，禁止访问业务 `.env`。
- **数据共享边界**：通过 Linux ACL 对 `data` 与 `workspace` 做最小共享；业务进程与网关同处 LinuxFS 并共用 SQLite/WAL，**严禁跨 VM 通过 virtiofs 共用活库**。
- **网络与自启**（参考 [Lima 配置与 forward](https://lima-vm.io/docs/config/)、[systemd user 与 linger](https://docs.docker.com/engine/security/rootless/tips/)）：
  - Mac 仅转发（forward）`4871`（preview）、`4872`（console）、`4873`（studio）。
  - Linux user units 启用 `linger` 实现自恢复，Mac LaunchAgent 仅负责拉起 VM。

## 2. 命令委派与切换门禁

**运行时委派机制（候选）**
- `scripts/linux-runtime.mjs` 读取权限为 `chmod 600` 的 `.crewos-linux-runtime.json`（已加入 `.gitignore`），执行固定的 business/admin `systemctl` 命令。
- Manifest 必填字段：`version: 1`、`instance`、`runtimeRoot`（必须严格等于脚本所在仓库根目录）、`limactl` 绝对路径。
- 原 `npm` 脚本 `service:start|stop|status` 与 `admin:service:*`：
  - **无 manifest**：保留原 Mac LaunchAgent 行为。
  - **存在 manifest**：仅委派至 Linux，不启动 Mac 旧进程；`install` / `uninstall` 拒绝执行并提示查阅本说明。
- **写入门禁**：`.crewos-linux-runtime.json` 仅在迁移核验通过后写入，严禁提前写入或预先宣称迁移完成。

**切换步骤与一致性核对**
1. **停机与清零**：先停止 Mac 业务与 admin 两个 bot（**旧 Mac 进程关闭后才允许 guest 连接飞书，严禁双消费者同时在线**）；确认 `execution leases` 为零且 `pending docs` 已清零。
2. **快照与备份**：使用 SQLite backup API 导出一致快照并执行 `quick_check`；同步备份 `workspace`、`.env`、LaunchAgent `plist`、`dist` 及源码 `revision`。
3. **单写约束**：将快照与备份迁入 guest nativeFS 后，严禁同时写入 Mac 与 Linux 两份数据库。
4. **基线核对**：启动 guest 服务后，逐项核对原有 16 个项目的状态、pin、预算与 summary 保持不变（仅允许新预览或新测试产生变更），并实测各服务与端口状态。

## 3. 回滚与恢复方式

若切换核验失败或需退回 macOS，按以下顺序执行：
1. 先停用 Mac 的 `cn.crewos.linux-runtime` 自启，再在 guest 对业务、admin 与 preview 的 user units 执行 `disable --now`。随后 bootout 该 Mac VM LaunchAgent 并停止 VM，保证重启也不会恢复旧消费者。
2. **增量保全**：若 guest 运行期间已产生新飞书消息或业务变更，**必须先导出保全**，严禁直接覆盖数据。
3. 确认增量已完整保全后，使用同一时点的 DB 与 `workspace` 恢复 Mac 侧数据；已有新业务时优先完整迁回最新一致状态。
4. 删除 `.crewos-linux-runtime.json` 后，先对两个原生标签执行 `launchctl enable gui/$(id -u)/cn.crewos.feishu-business` 与 `launchctl enable gui/$(id -u)/cn.crewos.feishu-admin`，再运行原 Mac 的 `npm run service:start` 与 `npm run admin:service:start`。只删除 manifest 不会解除安装器持久设置的 disabled override。

## 4. 待真实验收清单（未通过前不可宣称上线）

- [ ] **飞书预览闭环**：新建飞书项目 `final` 批准 → 触发真实 `healthy lease` → 同话题返回可用预览 URL → 浏览器交互正常。
- [ ] **租约复用与销毁**：`W07` 复用同一租约 → `owner` 触发停止后访问返回 `404`，且临时卷、独立网络与容器清零。
- [ ] **异常与基线稳定性**：预览网关重启、租约到期自动清理正常；原有 16 个项目数据不受影响。
- [ ] **独立验证项**：工坊（studio）能力需另行单独验收，不在本文宣称通过。
