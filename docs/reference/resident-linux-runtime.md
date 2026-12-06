# CrewOS 本机 Linux 常驻运维参考

模型网关的独立 Bifrost Compose 与候选用户服务见[部署模板](model-gateway-deployment.md)。该模板未在 `crewos-resident` 安装、启动或接入模型流量；现有常驻运行状态仍以本页已验记录为准。

自 2026-12-03 起，CrewOS 业务与管理员常驻消费者已从迁移基线 `8dbceb8` 迁入 Lima guest `crewos-resident` 运行；macOS 原生业务/admin Bot 已停止；Mac 继续提供 VM 控制入口，其旧业务库与工作区保留迁移前副本。本文为当前接手环境的运维参考，相关配置与预览架构见 [configuration.md](./configuration.md) 与 [preview.md](./preview.md)。

## 1. 运行位置与双 Namespace 拓扑

Mac 宿主机与 guest 故意使用相同的已登记项目根路径（下文以 `RUNTIME_ROOT` 指代该路径；它不是要求修改 `HOME` 或系统环境的指令），但两者处于完全隔离的 namespace 与文件副本中。guest 运行于 Lima `2.1.4`（Ubuntu `26.04` aarch64，4 CPU / 6 GB / 40 GB，`mounts: []`，Linux 原生文件系统），Mac 仅向本机回环转发 `4871`、`4872`、`4873` 端口，无公网暴露。

| 运行位置 / 账户 | 承载进程与服务 | Socket / 端口 | 数据与隔离边界 |
| :--- | :--- | :--- | :--- |
| **macOS 宿主机** | `cn.crewos.linux-runtime` LaunchAgent（仅拉起 VM） | 回环转发 `4871`（preview）、`4872`（console）、`4873`（studio） | 旧业务 DB/`workspace` 保留迁移前副本，不作为当前业务写入源；Mac 控制代码、manifest 与 VM 启动日志仍独立维护。原始切换快照存放在“迁移前私有备份” |
| **Guest `UID501`**（已开 `linger`） | `crewos-business.service`、`crewos-admin.service`、独立 rootless Docker | `/run/user/501/docker.sock` | 独占业务 `.env` 与评测签名密钥；业务与 admin 共用 guest 同一套 SQLite+WAL 与 `workspace` |
| **Guest `UID1000`**（已开 `linger`） | `crewos-preview.service`（[preview.compose.yaml](../../deploy/preview.compose.yaml)）、专用 rootless Docker（label `crewos.preview.dedicated=true`） | `/run/user/1000/docker.sock` | 独立干净 Git 归档源码；ACL 仅对 `data` 所需位置 RW、`pack-snapshots` R、`workspace` R/default R；禁读业务 `.env` 与评测签名密钥 |

关键约束与现状边界：
- **严禁跨边界写库**：禁止在 Mac 与 guest 之间共享活库或跨 virtiofs 写 SQLite WAL。Git 仅保存源码与文档，不保存 `.env`、SQLite 库、`workspace` 或评测签名密钥。
- **独立 Rootless Docker**：两套 daemon 均为 Engine/CLI `29.10.1`、rootlesskit `3.3.0`、`cgroupv2 + systemd`，拥有独立数据根与 `uidmap`/`subuid` 区间，交叉连接 socket 会返回 `permission denied`；全局 rootful `docker.service`/`.socket` 保持 `inactive + disabled`。
- **容器与安全基线**：AppArmor 非特权 `userns` 限制保持 `1` 并保留官方 rootlesskit profile（容器级 AppArmor profile 实测为空）。preview gateway 容器只读 rootfs、仅挂载 `data`（RW）与 `workspace`（RO），不挂 `home` 或 `.env`；`socket-proxy` 仅只读挂载 `/run/user/1000/docker.sock`。**注意**：gateway 容器内 `uid 0:0` 映射为宿主 `UID1000`，而非宿主 root，切勿直接将宿主 `UID1000` 填入容器 UID 配置。
- **Preview 环境文件与 Mermaid**：`preview.env` 权限为 `0600`，仅含 `CREWOS_RUNTIME_ROOT`、`CREWOS_PREVIEW_ROOTLESS_SOCKET`、`CREWOS_PREVIEW_DOCKER_BIN` 与 `CREWOS_CONSOLE_PORT=4872` 四项，不含飞书或模型 key。Mermaid 已使用业务 `HOME` 下非隐藏目录 `crewos-mermaid`（pinned 依赖 `12.2.0`、`browserPath: /snap/bin/chromium`、无额外 flags）通过 `checkResidentMermaidConfig` 真实 PNG 签名与体积预检；不得为 Snap Chromium 开放 `/Users`、增加宿主 mount、关闭 `userns`/AppArmor/sandbox，或删除清理其它 Docker/Colima 资产。

## 2. 只读核查命令

日常巡检使用以下命令；严禁在排障或交接输出中打印 `launchctl` 全量继承环境变量、`.env` 正文或敏感日志正文：

```zsh
# 1. VM 状态（应为 Running）
limactl list crewos-resident --format '{{.Status}}'

# 2. 业务与管理员 units（UID501）
limactl shell crewos-resident -- sudo -iu '#501' env XDG_RUNTIME_DIR=/run/user/501 \
  systemctl --user show crewos-business.service crewos-admin.service \
  -p ActiveState -p SubState -p UnitFileState -p MainPID -p ExecMainStatus

# 3. Preview 与专用 Docker（UID1000；preview 为 oneshot，active(exited) 即成功）
limactl shell crewos-resident -- sudo -iu '#1000' env XDG_RUNTIME_DIR=/run/user/1000 \
  systemctl --user show crewos-preview.service docker.service \
  -p ActiveState -p SubState -p UnitFileState -p MainPID

# 4. 本机转发端口可达性（仅证明端口/idle 健康检查，不代表真实业务闭环通过）
curl --fail http://127.0.0.1:4871/healthz

# 5. Mac VM LaunchAgent 状态与 PID 存活
launchctl list cn.crewos.linux-runtime
runtime_pid=$(launchctl list cn.crewos.linux-runtime | sed -n 's/.*"PID" = \([0-9][0-9]*\);/\1/p')
test -n "$runtime_pid" && ps -p "$runtime_pid" -o pid,ppid,stat,comm
```

`4872`（console）与 `4873`（studio）返回 HTTP `200` 仅表示监听端口可达，不可替代业务或工坊 eval 验收。

## 3. 日常启停与服务契约

本轮已将 Mac 控制根 fast-forward 至主线运行代码，并确认 `scripts/service.mjs` 与 `scripts/admin-service.mjs` 接入 `delegateLinuxService`；实际运行两项 npm status，返回的 guest PID、运行与退出状态均与直接 `systemctl` 一致。后续迁移到新控制根时，仍须先升级包装器并核对 manifest，仅放置 manifest 不会改变旧版代码的行为。

Mac 控制仓库根（`RUNTIME_ROOT`）已启用 `.crewos-linux-runtime.json`，由 [scripts/linux-runtime.mjs](../../scripts/linux-runtime.mjs) 校验（必须为常规文件、非 symlink、当前用户持有、`chmod 0600`、仅含 `version: 1`、`instance`、`runtimeRoot`、`limactl` 四字段，`runtimeRoot` 严格等于脚本所在仓库根，`limactl` 为可执行绝对路径）。

**高风险提示**：
- 必须从**已登记 manifest 的 Mac 控制根 `RUNTIME_ROOT`** 执行 `npm` 包装命令。在任意未放置 manifest 的 worktree 中执行会走旧 Mac fallback，可能错误唤醒旧 Mac Bot 并导致双消费者冲突。
- 在包装器已接入 `delegateLinuxService` 且 manifest 合法时，`npm run service:start|stop|status` 与 `npm run admin:service:start|stop|status` 会通过 `limactl shell crewos-resident -- systemctl --user` 委派至 guest `UID501`；`install` / `uninstall` 会直接拒绝，防止重建 Mac 原生 Bot。若 VM 未运行，委派直接失败，不会自动退回 Mac。

| 组件 / Unit | 位置与定义 | 运行与启停行为 |
| :--- | :--- | :--- |
| `crewos-business.service` / `crewos-admin.service` | Guest `UID501`（[resident-business.service](../../deploy/resident-business.service)、[resident-admin.service](../../deploy/resident-admin.service)） | `Type=simple`、`Restart=on-failure`、`RestartSec=10`、`TimeoutStopSec=45`；`npm ... start` 实际执行 `restart`，`stop` 仅停止进程（**不 `disable`**） |
| `crewos-preview.service` | Guest `UID1000`（[resident-preview.service](../../deploy/resident-preview.service)） | `Type=oneshot`、`RemainAfterExit=yes`、`Requires` 专用 `docker`；`ExecStart` 跑 `node scripts/preview-compose.mjs up`，`ExecStop` 跑 `down`；`active (exited)` 配合 gateway `healthy` 为正常状态 |
| `cn.crewos.linux-runtime` | Mac LaunchAgent（由 [scripts/linux-runtime-install.mjs](../../scripts/linux-runtime-install.mjs) 安装） | `limactl start --foreground crewos-resident`，`RunAtLoad=true`、`KeepAlive`（`SuccessfulExit=false`）、`ThrottleInterval=30`；不加载飞书凭据，不直接运行 Bot |
| `cn.crewos.feishu-business` / `cn.crewos.feishu-admin` | Mac 旧 LaunchAgent | 安装器已写入持久 `disabled` override；仅删除 manifest 不会解除，回滚时必须显式 `launchctl enable` |

## 4. 暂停本机并切换至其它电脑测试

同一飞书应用严禁双端同时在线消费。当需要暂停本机并改用其它电脑测试同一应用时，必须做**持久停用**，不可仅执行 `npm ... stop` 或 `kill` PID（`stop` 不撤销 enabled；下次用户管理器或 VM 启动仍会恢复服务）：

1. **收束在线状态**：先确认执行任务与待交付项已安全收束（或已保全未闭合账本）。若存在活动中的 preview 租约，须按负责人停止/回收流程核对或保全其状态——`preview-compose down` 不会自动释放所有独立应用租约。
2. **持久停用 Guest 三个 Unit**：
   ```zsh
   limactl shell crewos-resident -- sudo -iu '#501' env XDG_RUNTIME_DIR=/run/user/501 \
     systemctl --user disable --now crewos-business.service crewos-admin.service

   limactl shell crewos-resident -- sudo -iu '#1000' env XDG_RUNTIME_DIR=/run/user/1000 \
     systemctl --user disable --now crewos-preview.service
   ```
3. **验证下线后再启动异机**：用第 2 节 `systemctl --user show` 同时确认三者 `ActiveState=inactive`、`UnitFileState=disabled`，再在其它电脑启动测试消费者。
4. **恢复本机运行**：先确认其它电脑的同应用消费者已彻底下线，再用对应账户执行 `enable --now`（`start`/`restart` 无法替代持久 `enable`），随后核对端口与唯一连接状态：
   ```zsh
   limactl shell crewos-resident -- sudo -iu '#501' env XDG_RUNTIME_DIR=/run/user/501 \
     systemctl --user enable --now crewos-business.service crewos-admin.service

   limactl shell crewos-resident -- sudo -iu '#1000' env XDG_RUNTIME_DIR=/run/user/1000 \
     systemctl --user enable --now crewos-preview.service
   ```

## 5. 无损增量回滚至 macOS

若必须退回 macOS 运行，**严禁直接用“迁移前私有备份”覆盖 guest 运行后产生的新消息、费用、账本或 eval 状态，也严禁用普通 `cp` 复制仍在写入的 SQLite/WAL，更不可先停掉 VM 再导出只能在 guest 访问的增量。**

按以下顺序执行（全程保持单一消费者，失败时不自动开启双端）：

1. **冻结写入并持久停用 Guest 服务（保持 VM 运行）**：先按第 4 节收束在途任务与活动租约，并在 `UID501` 与 `UID1000` 执行 `systemctl --user disable --now` 停用 `crewos-business.service`、`crewos-admin.service` 与 `crewos-preview.service`。
2. **在 Guest 仍运行时导出一致增量快照**：使用 SQLite backup API 导出一致库快照并执行 `PRAGMA quick_check`（确认 `ok`），同步保全同一时点的 `workspace`、formal `pack-snapshots`、注册表、账本及交付 `outbox`；`.env` 与评测签名密钥单独私有保存。
3. **关闭 Linux 控制链路**：停用并 `bootout` Mac `cn.crewos.linux-runtime` LaunchAgent，必要时执行 `limactl stop crewos-resident`，确保 Linux 侧不会恢复消费者。
4. **迁回最新状态到 Mac**：将第 2 步导出的同一时点最新 DB、`workspace` 及相关状态恢复至 Mac `RUNTIME_ROOT`。
5. **解除委托与旧服务屏蔽**：备份 `.crewos-linux-runtime.json` 后将其移出 Mac 控制根 `RUNTIME_ROOT`，然后显式解除两个旧标签的 `disabled` 锁：
   ```zsh
   launchctl enable "gui/$(id -u)/cn.crewos.feishu-business"
   launchctl enable "gui/$(id -u)/cn.crewos.feishu-admin"
   ```
6. **恢复 Mac Bot**：确认 guest 确实停机后，再执行 `npm run service:start` 与 `npm run admin:service:start` 启动 Mac 原生消费者。

## 6. 已核查基线与未闭合验收边界

本节区分已实测验证的运行事实与仍在推进中的真实业务闭环，不得混同：

| 验证层级 | 已核实范围 | 明确未证明 / 未闭合范围 |
| :--- | :--- | :--- |
| **故障自恢复与受控冷启** | 故意配置不存在的固定沙箱镜像，观察到业务进程 `exit 1`、systemd 自动 `restart` 一次且恢复配置后 `4872` 恢复；受控停止 VM 后经 `launchctl kickstart` 启动 `cn.crewos.linux-runtime`，VM 进入 `Running`，两 Bot 与 preview 自启且 `4871`/`4873` 可达 | **不是整机重启验收**；不证明睡眠唤醒恢复、所有宿主机重启场景，或存在活动租约时的故障恢复 |
| **数据基线（只读快照）** | 冷启后在 SQLite `mode=ro` + `query_only` 事务测得 `PRAGMA quick_check=ok`；`16` 个 `projects`、`1` 个 `channel`、`2` 条 `business_project_summaries`、`7` 个 `crew_packs` 逐字段精确一致（`missing/changed/extra` 均为 `0`），`preview_leases=0` | 该数字是切换核验时点，不限制后续正常新项目/eval/发布产生受记录增量；此核验时点新团队 `channel` 尚未 `activate` |
| **新增后旧行复核** | 本轮项目与团队包新增后，对迁移前 `16` 个项目、`7` 个包、`2` 条摘要逐字段重核，`missing/changed=0`；2026-12-03 该次核验时总量 `17/8/3` 各新增 1，唯一 channel 仅 `default_pack_id` 与 `channel_context` 因显式激活改变，`PRAGMA quick_check=ok`、活动数 `0`。 | 这证明旧行保全，不要求新增行与迁移前基线相同；主线运行代码已在双账户部署并完成飞书/Web 复核；Mac 控制根与实际 npm 委派也已核对。 |
| **容器与 Preview 现场链** | 双 rootless daemon 通过固定镜像无网/无 bind/只读 canary，`4871/healthz` 正常。2026-12-03 的正式团队项目已完成终审 → `done` → 自动健康租约 → 原话题 URL → Web W-07 与外部页面同租约交互；仅重建网关后原应用容器、网络、卷及到期时间不变且数据保持。负责人停止后直接 HTTP `404`，应用容器、加载器、卷和网络不存在，项目状态与费用未变。详见[本轮现场记录](../archive/acceptance/2026-12-03-preview-studio-live.md)。 | 网关重建接回租约不等于 daemon 故障恢复；本轮由负责人主动停止，未测自然到期回收、整机重启或跨主机恢复。 |
| **Studio / Eval 链** | 独立管理员工坊真实完成精确版本克隆、CAS 编辑、doctor、8/8 签名模型评测、固定 ZIP 发布下载和准入群独立激活；`4873` 本机可达。 | 评测是声明节点探针，不替代真实工具链或自动语义造队；生产 SSO 未做。 |

## 7. 换库升级：冷备旧历史，迁入团队配置

维护者在删除旧执行器后的版本升级测试 guest 时使用此流程。工具只在本地业务根运行，不连接 Lima、不读取 `.env`，默认 dry-run；`--apply` 才移动文件。表与磁盘目录的逐项取舍见[换库数据清单](../implementation/resident-db-reset-plan.md)。操作前记录当前 guest 代码提交及三个 unit 状态，确认旧项目与预览已收束；旧项目、费用、群聊正文和评测任务仅留冷备，新库不再提供查询。

1. **停服并防止自动重启。** 在 Mac 侧按第 4 节的 `limactl shell` 命令，对 `UID501` 的 business/admin 和 `UID1000` 的 preview 执行 `systemctl --user disable --now`。再次检查三者 `ActiveState=inactive`、`UnitFileState=disabled`，确认没有其它同应用消费者；保持 VM 运行。脚本还会检查旧 DB 文件是否被进程持有，并在可访问时检查本用户 business/admin unit；检查失败或发现持有者会拒绝 apply。
2. **在 guest 的业务账户进入已升级的代码根。** 以下命令在 guest 内执行，`RUNTIME_ROOT` 是实际业务根的绝对路径；`COLD_BACKUP` 指向同一文件系统、仓库外一个尚不存在的目录。先在新代码上完成依赖安装与构建，再预览精确迁移计划：
   ```sh
   cd "$RUNTIME_ROOT"
   npm ci
   COLD_BACKUP="$(dirname "$RUNTIME_ROOT")/crewos-cold-backups/reset-$(date -u +%Y%m%dT%H%M%SZ)"
   npm run db:reset -- --root "$RUNTIME_ROOT" --backup-dir "$COLD_BACKUP"
   ```
   若业务库不在默认 `data/crewos.sqlite`，两个命令都加 `--db data/<实际库名>.sqlite`。核对输出中 `oldCounts`、`migrated`、`skipped`、`skippedPacks`、`defaultPackFallbacks`、`retiredRuntimeMentions`、快照和 ZIP 路径。`crew_packs` 仅保留默认包或已发布会话指向的版本，以及每个包最新登记的可用版本；内置包登记以当前 `crews/` 的内容为准。旧版本应在 `skippedPacks` 中标为 `historical_version`；`retiredRuntimeMentions` 逐包列出保留版本中仍提及未准入运行时的文件位置，供维护者检查，不会改写文件。dry-run 不创建冷备目录，也不移动活文件。
3. **执行并检查本地结果。** 停服状态保持不变，先记录旧主库的 `stat -c '%a %n' data/crewos.sqlite` 与 `getfacl -cp data/crewos.sqlite` 输出，特别确认 `user:crewpreview`、`mask::` 和 `#effective`；用同一个冷备目录执行：
   ```sh
   npm run db:reset -- --root "$RUNTIME_ROOT" --backup-dir "$COLD_BACKUP" --apply
   ```
   输出 `mode: applied` 和 `coldBackup` 绝对路径后，确认 `PRAGMA foreign_key_check` 为空、`integrity_check=ok`；脚本已执行两项检查，并恢复旧主库模式、访问 ACL 和 mask 到新主库及当时存在的 WAL/SHM。旧库中有效可读写的具名 user/group 条目若在新文件上变为 `#effective:r--`，脚本会报错并回滚。复核 `retiredRuntimeMentions` 与 dry-run 一致，并用只读 SQLite 核对 `channels`、`crew_packs`、`crewforge_sessions` 与 `projects`、`runtime_attempts`、`project_events`、`source_ledger` 行数。保留冷备原位，不把它移入 Git 或发到飞书。
4. **启动与现场核对。** 先恢复 business/admin，使其重新打开 WAL，然后在 guest 业务根执行 `getfacl -cp data/crewos.sqlite data/crewos.sqlite-wal data/crewos.sqlite-shm`：三者的 `user:crewpreview` 均须有有效 `rw`，`mask::` 须含 `w`，不能出现该条目 `#effective:r--`。`CrewDb` 会在打开 WAL 后按主库 ACL 对齐重建的 sidecar。再恢复 preview，并按第 4 节核对三个 unit 状态；检查两个 Bot 连接 ready、`4871/healthz` 及 `4872`/`4873` 端口。用测试群检查群名、背景、预算、默认团队和管理员已发布团队；旧项目列表应为空。再由维护者决定是否新建最小项目验证新账单与快照路径。离线合成库测试和 CI 不能替代本步 guest 与飞书现场验收。

### 换库回滚

若迁移或启动核对失败，先再次持久停用三个 unit，保留失败后的新库和目录作为 `COLD_BACKUP/post-reset/`，再把 `COLD_BACKUP/old/` 中同名路径移回业务根。移动顺序覆盖 `data/crewos.sqlite` 及其 `-wal`、`-shm`、`-journal`、`workspace/`、`data/pack-snapshots/`、`data/forge-releases/`、`data/external-runtimes/`、`data/agent-homes/`、`data/intake/`、`data/archives/`、`data/incidents/`、`data/forge-reports/`、`data/forge-eval-usage/`、`data/forge-eval-diagnostics/`；只移动实际存在的路径，不覆盖其它 `data/` 内容或 `.env`。恢复与旧库兼容的上一版代码和依赖，复核旧库 `integrity_check`、群与项目数量，再按第 4 节恢复服务。若脚本在 apply 中途报错，先检查它打印的冷备路径和自动恢复结果，确认文件位置后再手动操作；不要在来源不明时启动新旧两套消费者。
