# CrewOS 飞书数字战队平台 · 核心流程路线与代码实现规范

> **第 03 册（共 4 册）· 核心流程路线与代码实现规范**  
> 以生产级 TypeScript (Node 24) 与基础设施配置代码，完整定义七大核心运行回路、开源 SDK 协同调用链、安全护栏与分阶段实施排期


| 规范维度 | 说明 |
| --- | --- |
| **套件组成** | 第 01 册：原型交互与组件拆解规范 ／ 第 02 册：技术架构与施工图深度拆解 ／ 第 03 册：核心流程路线与代码实现规范 ／ 第 04 册：角色本体规范与标杆团队包全量样板 |
| **覆盖代码路线** | ① 容器与 OpenClaw 宿主编排 ② 双域名入站、0ms 斜杠与多模态缓存 ③ pi-durable 状态机、预算熔断与校验/Hook分离 ④ OpenClaw SDK、ACP、CC Switch 熔断与 SocketProxy 沙箱 ⑤ 唯一云文档乐观锁、画板制图与局部手术 ⑥ 代理兼容防 SSRF、增量 SSE、Promptfoo 飞轮与优雅停机 |
| **工程技术规范** | Node.js 24 LTS + TypeScript 5.8 Strict + node:sqlite WAL + @openclaw/gateway-client + @earendil-works/pi-durable + feishu-docx-engine + Promptfoo |
| **内嵌视觉资产** | 代码流程路线图 07（核心运行链路与开源 SDK 协同调用时序总览） |


---

## 1. 核心运行链路总览与宿主基础设施配置


![图 1-1：CrewOS 核心运行链路与开源 SDK 协同调用时序总览](./assets/07-core-runtime-sequence.png)

*图 1-1：CrewOS 核心运行链路与开源 SDK 协同调用时序总览*


### 1.1 生产容器安全编排配置（docker-compose.prod.yml）

通过只读受限的 `tecnativa/docker-socket-proxy` 向主编排服务暴露安全的容器生命周期 API，既支持在容器化部署环境中调度 Python 数据计算沙箱与全栈预览容器，又彻底阻断特权逃逸与宿主机卷挂载风险。


> **代码清单 · YAML · docker-compose.prod.yml**

```yaml
services:
  socket-proxy:
    image: tecnativa/docker-socket-proxy:0.3
    restart: unless-stopped
    environment:
      CONTAINERS: 1
      EXEC: 1
      IMAGES: 1
      INFO: 1
      POST: 1
      PRIVILEGED: 0      # 硬禁止创建特权容器
      VOLUMES: 0         # 硬禁止挂载宿主机任意目录（文件交换统一走内存 Tar 流）
      NETWORKS: 0
      SWARM: 0
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    networks:
      - crew-control

  openclaw-gateway:
    image: ghcr.io/openclaw/openclaw:2026.10
    restart: unless-stopped
    environment:
      OPENCLAW_GATEWAY_TOKEN: ${OPENCLAW_GATEWAY_TOKEN}
      OPENCLAW_STATE_DIR: /var/lib/openclaw
    volumes:
      - ./data/openclaw:/var/lib/openclaw
      - ./crews:/srv/crews:ro
      - ./workspace:/srv/workspace
    networks:
      - crew-control

  crewos-server:
    build: .
    restart: unless-stopped
    stop_grace_period: 30s
    depends_on: [socket-proxy, openclaw-gateway]
    ports:
      - "4870:4870"      # Web 全景指挥台与增量 SSE 端口
      - "4871:4871"      # 物理不同源 CSP 隔离沙箱预览端口
    environment:
      FEISHU_DOMAIN: ${FEISHU_DOMAIN:-feishu}
      FEISHU_APP_ID: ${FEISHU_APP_ID}
      FEISHU_APP_SECRET: ${FEISHU_APP_SECRET}
      OPENCLAW_WS_URL: ws://openclaw-gateway:18789
      OPENCLAW_GATEWAY_TOKEN: ${OPENCLAW_GATEWAY_TOKEN}
      DOCKER_PROXY_HOST: http://socket-proxy:2375
    volumes:
      - ./data:/srv/data
      - ./crews:/srv/crews:ro
      - ./workspace:/srv/workspace
    networks:
      - crew-control
      - public-egress

networks:
  crew-control:
    internal: true
  public-egress: {}
```


### 1.2 OpenClaw 多角色 Profile、memory-wiki 与 ACP 宿主配置（openclaw.json5）


> **代码清单 · JSON5 · data/openclaw/openclaw.json**

```json5
{
  gateway: {
    bind: "0.0.0.0",
    auth: { mode: "token", token: "${OPENCLAW_GATEWAY_TOKEN}" },
  },
  plugins: {
    entries: {
      "memory-wiki": {
        enabled: true,
        config: {
          vaultMode: "isolated",
          vault: {
            scope: "agent",                  // 每个角色本体拥有物理隔离的编译型 Wiki 知识库
            path: "/var/lib/openclaw/wiki",
          },
          render: { createDashboards: true }, // 自动维护 contradictions.md 与 stale-pages.md
        },
      },
    },
  },
  agents: {
    ownership: "explicit",
    defaults: {
      systemAgent: { agentId: "coordinator" },
      utilityModel: "local-proxy/fast-tier",
    },
    entries: {
      "coordinator": {
        name: "总协调官 · 苏明",
        workspace: "/srv/crews/fullstack-product-crew/roles/coordinator",
        model: { primary: "local-proxy/default-tier", fallbacks: ["local-proxy/backup-tier"] },
        skills: ["scope-clarify-and-dispatch"],
        subagents: { allowAgents: ["spec-architect", "fullstack-builder", "qa-security-auditor", "docs-growth-specialist"] },
        sandbox: { mode: "all", scope: "agent", workspaceAccess: "rw" },
        tools: { deny: ["exec", "process", "browser"] },
      },
      "spec-architect": {
        name: "方案与原型架构师 · 林深",
        workspace: "/srv/crews/fullstack-product-crew/roles/spec-architect",
        model: { primary: "local-proxy/strong-tier", fallbacks: ["local-proxy/default-tier"] },
        skills: ["executable-prd-and-contract"],
        sandbox: { mode: "all", scope: "agent", workspaceAccess: "rw" },
        tools: { deny: ["exec", "process"] },
      },
      "fullstack-builder": {
        name: "全栈研发工程师 · 陈默",
        workspace: "/srv/crews/fullstack-product-crew/roles/fullstack-builder",
        skills: ["tdd-slice-implementation"],
        tools: { profile: "coding" },
        runtime: {
          type: "acp",                       // 重型研发节点经标准 ACP 挂载外部 Codex 或 Claude Code
          acp: { agent: "codex", backend: "acpx", mode: "persistent" },
        },
      },
      "qa-security-auditor": {
        name: "测试与安全审计官 · 顾严",
        workspace: "/srv/crews/fullstack-product-crew/roles/qa-security-auditor",
        model: { primary: "local-proxy/critic-tier", fallbacks: [] },
        skills: ["adversarial-verify-and-audit"],
        sandbox: { mode: "all", scope: "agent", workspaceAccess: "ro" }, // 对业务代码严格只读
        tools: { allow: ["read", "wiki_search", "wiki_get", "sandbox_test_runner"], deny: ["write", "edit", "exec"] },
      },
      "docs-growth-specialist": {
        name: "文档与增长交付官 · 许知",
        workspace: "/srv/crews/fullstack-product-crew/roles/docs-growth-specialist",
        skills: ["feishu-doc-and-diagram-delivery"],
        runtime: {
          type: "acp",                       // 可按需挂接 Hermes Profile 获取自动提炼新技能的自进化能力
          acp: { agent: "hermes", backend: "hermes -p growth-researcher acp", mode: "persistent" },
        },
      },
    },
  },
}
```


---

## 2. 流程路线一：飞书/Lark 入站、0ms 斜杠管控与多模态提取管线


> **代码清单 · TypeScript · apps/server/src/gateway/feishu-channel.ts & intake-parser.ts**

```typescript
import * as Lark from '@larksuiteoapi/node-sdk';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export function resolveLarkDomain(domainFlag: string) {
  return domainFlag === 'lark'
    ? { sdkDomain: Lark.Domain.Lark, webBase: 'https://www.larksuite.com' }
    : { sdkDomain: Lark.Domain.Feishu, webBase: 'https://feishu.cn' };
}

// 1. 0ms 零费用斜杠管控拦截器：不经过任何模型推理，直查/直控 SQLite 与活跃句柄
const SLASH_CMD_RE = /^\/(status|budget|stop|help)(?:\s+(.*))?$/i;

export async function tryHandleSlashFastPath(deps: any, ev: {
  chatId: string; rootId: string | null; text: string; senderUnionId: string; replyCard: (card: any) => Promise<void>;
}): Promise<boolean> {
  const m = ev.text.trim().match(SLASH_CMD_RE);
  if (!m) return false;
  const cmd = m[1].toLowerCase();
  const arg = (m[2] || '').trim();

  if (cmd === 'status') {
    const activeList = deps.db.listActiveProjectsInChat(ev.chatId);
    const lanes = deps.lanes.snapshot();
    await ev.replyCard(deps.cards.renderSlashStatusCard({ activeList, lanes }));
    return true;
  }
  if (cmd === 'budget') {
    const proj = ev.rootId ? deps.db.getProjectByThread(ev.chatId, ev.rootId) : null;
    const chatTodayUsd = deps.db.sumChatTodaySpent(ev.chatId);
    await ev.replyCard(deps.cards.renderSlashBudgetCard({ proj, chatTodayUsd }));
    return true;
  }
  if (cmd === 'stop') {
    const target = arg ? deps.db.getProject(arg) : (ev.rootId ? deps.db.getProjectByThread(ev.chatId, ev.rootId) : null);
    if (!target) {
      await ev.replyCard(deps.cards.renderToastNotice('未定位到在途项目，请在对应话题内发送 /stop 或指定 /stop P-xxx'));
      return true;
    }
    await deps.openclawBridge.abortProjectTurns(target.id);
    deps.db.updateProjectStatus(target.id, { status: 'error_paused', error_message: '已被人工执行 /stop 中断' });
    await ev.replyCard(deps.cards.renderToastNotice(`⏹ 已立即中断项目 ${target.id} 当前执行步骤`));
    return true;
  }
  await ev.replyCard(deps.cards.renderSlashHelpCard());
  return true;
}

// 2. 低成本多模态预处理：SHA256 判重缓存 + 微软 markitdown 零费抽文档表格 + 轻量视觉建档
export async function ingestInboundMedia(
  db: any, larkClient: any, messageId: string, attachments: any[], workspaceDir: string, visionDigestFn: Function
) {
  const inputsDir = path.join(workspaceDir, 'inputs');
  await mkdir(inputsDir, { recursive: true });
  const parsed = [];

  for (const att of attachments) {
    const buf: Buffer = await larkClient.downloadMessageResource(messageId, att.fileKey, att.type);
    if (buf.byteLength > 30 * 1024 * 1024) {
      throw new Error(`附件 ${att.name} 超过 30MB 单文件上限`);
    }
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const safeName = att.name.replace(/[^a-zA-Z0-9._一-龥-]/g, '_');
    const rawPath = path.join(inputsDir, safeName);
    await writeFile(rawPath, buf);

    const now = new Date().toISOString();
    const hit = db.prepare('SELECT parsed_markdown FROM media_parse_cache WHERE file_sha256 = ?').get(sha256);
    let md: string;

    if (hit) {
      md = hit.parsed_markdown;
      db.prepare('UPDATE media_parse_cache SET last_hit_at = ? WHERE file_sha256 = ?').run(now, sha256);
    } else if (/\.(xlsx|xls|csv|docx|pptx|pdf)$/i.test(safeName)) {
      // 调用微软开源 markitdown CLI 零 Token 提取表格表头与文档结构；扫描件 PDF 自动回退轻量 OCR
      const { stdout } = await execFileAsync('markitdown', [rawPath], { maxBuffer: 10 * 1024 * 1024 });
      md = stdout.trim().length >= 80
        ? stdout
        : await visionDigestFn({ mode: 'scanned_ocr', filePath: rawPath, maxPages: 12 });
      db.prepare('INSERT INTO media_parse_cache VALUES (?, ?, ?, ?, ?)').run(sha256, att.type, md, now, now);
    } else if (att.type === 'image' || /\.(png|jpe?g|webp)$/i.test(safeName)) {
      md = await visionDigestFn({
        mode: 'image_ocr_and_layout',
        filePath: rawPath,
        prompt: '完整提取图中全部可见文字，并用200字客观记录排版层级、主色调与关键UI元素。',
      });
      db.prepare('INSERT INTO media_parse_cache VALUES (?, ?, ?, ?, ?)').run(sha256, 'image', md, now, now);
    } else {
      md = `# 已保存原始附件：inputs/${safeName}`;
    }

    const digestPath = path.join(inputsDir, `${safeName}.digest.md`);
    await writeFile(digestPath, md, 'utf8');
    parsed.push({ safeName, sha256, rawPath, digestPath, isImage: att.type === 'image' });
  }
  return parsed;
}
```


---

## 3. 流程路线二：pi-durable 编排状态机、预算熔断与校验/副作用分离


> **代码清单 · TypeScript · apps/server/src/engine/validators-hooks.ts, budget-telemetry.ts & durable-workflow.ts**

```typescript
import { createHash } from 'node:crypto';
import { openNodeSqliteStorage, defineTask, defineSignal } from '@earendil-works/pi-durable';
import { startObservationSpan } from '@earendil-works/pi-telemetry';

// ==================== 1. 纯函数校验器 (PureValidator) 与幂等副作用 (IdempotentHook) 分离 ====================
export interface ValidationVerdict {
  validatorName: string;
  passed: boolean;
  reason?: string;
}

export type PureValidator = (ctx: {
  projectDir: string;
  node: any;
  sourceLedgerIds: Set<string>;
}) => Promise<ValidationVerdict>;

export async function runPureValidators(validators: PureValidator[], ctx: any): Promise<ValidationVerdict[]> {
  const results: ValidationVerdict[] = [];
  for (const validate of validators) {
    // 纯校验严禁发起任何外部写请求，确保重跑 100 次结果完全确定且零外部副作用
    results.push(await validate(ctx));
  }
  return results;
}

export async function runIdempotentHook<T>(
  db: any,
  params: { projectId: string; nodeId: string; hookName: string; inputFingerprint: string },
  effectFn: () => Promise<T>
): Promise<T> {
  const key = createHash('sha256')
    .update(`${params.projectId}:${params.nodeId}:${params.hookName}:${params.inputFingerprint}`)
    .digest('hex');

  const existed = db.prepare('SELECT result_json FROM idempotent_hooks WHERE idempotency_key = ?').get(key);
  if (existed) {
    return JSON.parse(existed.result_json) as T; // 崩溃重放命中幂等表，绝不发双份群卡片或重复写文档！
  }
  const res = await effectFn();
  db.prepare('INSERT INTO idempotent_hooks VALUES (?, ?, ?, ?, ?)').run(
    key, params.projectId, params.hookName, JSON.stringify(res ?? null), new Date().toISOString()
  );
  return res;
}

// ==================== 2. 双维真金白银账单红线熔断器 + Span Trace 记录 ====================
export class BudgetCircuitBreaker {
  constructor(private db: any, private notifyWarnCard: Function) {}

  async recordAndEnforce(projectId: string, nodeId: string, stepUsageUsd: number, spanMeta: any) {
    const row = this.db.tx(() => {
      this.db.prepare('UPDATE projects SET spent_usd = spent_usd + ?, updated_at = ? WHERE id = ?')
        .run(stepUsageUsd, new Date().toISOString(), projectId);
      return this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
    });

    // (a) 单步红线检查：防工具调用异常死循环
    if (stepUsageUsd > row.step_limit_usd) {
      this.db.updateProjectStatus(projectId, {
        status: 'budget_paused',
        error_message: `节点 ${nodeId} 单步消耗 $${stepUsageUsd.toFixed(3)} 超过单步红线 $${row.step_limit_usd.toFixed(2)}`,
      });
      throw new Error('STEP_BUDGET_CIRCUIT_OPEN');
    }
    // (b) 项目累计 80% 黄牌预警（仅提醒一次，不中断）
    if (!row.budget_warned_80 && row.spent_usd >= row.budget_limit_usd * 0.8 && row.spent_usd < row.budget_limit_usd) {
      this.db.prepare('UPDATE projects SET budget_warned_80 = 1 WHERE id = ?').run(projectId);
      await this.notifyWarnCard(row);
    }
    // (c) 项目累计 100% 硬熔断安全停机
    if (row.spent_usd >= row.budget_limit_usd) {
      this.db.updateProjectStatus(projectId, {
        status: 'budget_paused',
        error_message: `累计消耗 $${row.spent_usd.toFixed(3)} 已触及项目预算上限 $${row.budget_limit_usd.toFixed(2)}`,
      });
      throw new Error('PROJECT_BUDGET_CIRCUIT_OPEN');
    }
    this.db.emitIncrementalEvent(projectId, 'telemetry_span', { nodeId, stepUsageUsd, totalUsd: row.spent_usd, ...spanMeta });
  }
}

// ==================== 3. 基于 @earendil-works/pi-durable 的话题项目编排主回路 ====================
export const GateDecisionSignal = defineSignal<{
  decision: 'approve' | 'reject';
  operatorUnionId: string;
  answers?: Record<string, string>;
  feedback?: string;
  captureAsEval?: boolean;
}>('human_gate_decision');

export function createTopicWorkflowRunner(deps: any) {
  const storage = openNodeSqliteStorage(deps.sqlitePath);

  const executeAgentStepTask = defineTask(
    'agent_step_task',
    async (input: { projectId: string; nodeId: string; lineageSha: string; attempt: number }) => {
      const span = startObservationSpan(`node:${input.nodeId}`, { projectId: input.projectId });
      const t0 = Date.now();
      try {
        const proj = deps.db.getProject(input.projectId);
        const pack = await deps.packs.loadLocked(proj.pack_id, proj.pack_version, proj.pack_hash);
        const node = pack.workflow.nodes.find((n: any) => n.id === input.nodeId);
        const lane = node.runtime?.startsWith('acp:') ? 'heavy_acp' : 'standard';

        const turnRes = await deps.lanes.runInLane(lane, () =>
          deps.openclawBridge.runRoleNode({
            project: proj,
            pack,
            node,
            idempotencyKey: `${input.projectId}:${input.nodeId}:${input.lineageSha}:${input.attempt}`,
          })
        );

        const durationMs = Date.now() - t0;
        const cacheHitRate = turnRes.inputTokens > 0
          ? Number((turnRes.cacheReadTokens / turnRes.inputTokens).toFixed(3))
          : 0;

        await deps.budget.recordAndEnforce(input.projectId, input.nodeId, turnRes.costUsd, {
          durationMs, cacheHitRate, model: turnRes.modelUsed, failoverCount: turnRes.failoverCount,
        });
        span.end({ status: 'ok', costUsd: turnRes.costUsd, cacheHitRate });
        return turnRes;
      } catch (err: any) {
        span.end({ status: 'error', message: err.message });
        throw err;
      }
    }
  );

  return { storage, executeAgentStepTask };
}
```


---

## 4. 流程路线三：OpenClaw SDK 角色调度、模型熔断与双态安全沙箱


> **代码清单 · TypeScript · apps/server/src/runtime/openclaw-bridge.ts, model-proxy.ts & docker-manager.ts**

```typescript
import { GatewayClient } from '@openclaw/gateway-client';
import { realpath, lstat } from 'node:fs/promises';
import path from 'node:path';

// 1. 官方 @openclaw/gateway-client v4 协议封装：支持幂等发送、CardKit 流式推送、中途 Steer 与毫秒级 Abort
export class OpenClawRoleBridge {
  private client: GatewayClient;
  private activeSessions = new Map<string, string>(); // projectId -> active sessionKey

  constructor(wsUrl: string, token: string) {
    this.client = new GatewayClient({
      url: wsUrl,
      minProtocol: 4,
      maxProtocol: 4,
      client: { id: 'crewos-orchestrator', version: '1.0.0', platform: 'linux', mode: 'operator' },
      role: 'operator',
      scopes: ['operator.read', 'operator.write'],
      auth: { token },
    });
  }

  async connect() {
    await this.client.connect();
  }

  async runRoleNode(params: { project: any; pack: any; node: any; idempotencyKey: string; progressCard?: any }) {
    const sessionKey = `agent:${params.node.role}:proj:${params.project.id}`;
    this.activeSessions.set(params.project.id, sessionKey);

    const unsubscribe = this.client.onEvent('agent', (ev: any) => {
      if (ev.sessionKey === sessionKey && ev.toolActivity) {
        params.progressCard?.pushThrottledUpdate(ev.toolActivity);
      }
    });

    try {
      const boardText = await params.pack.readProjectBoard(params.project.id);
      const res = await this.client.request('chat.send', {
        sessionKey,
        idempotencyKey: params.idempotencyKey, // OpenClaw 原生防重放幂等键
        message: [
          `【当前节点】${params.node.name}`,
          `【项目公共黑板】
${boardText}`,
          `【交付要求】请先通过 wiki_search/wiki_get 查阅你本职知识库的相关规范，严格将产出写入授权目录：${params.node.outputs.join(', ')}`,
        ].join('

'),
      });
      return res.usageSummary;
    } finally {
      unsubscribe();
      this.activeSessions.delete(params.project.id);
    }
  }

  async abortProjectTurns(projectId: string) {
    const sessionKey = this.activeSessions.get(projectId);
    if (sessionKey) {
      await this.client.request('chat.abort', { sessionKey });
    }
  }
}

// 2. 宿主递归 realpath 路径与原图权限守卫
export async function assertSafeWorkspacePath(
  projectRoot: string,
  roleSpec: { readDirs: string[]; writeDirs: string[]; visionAccess?: boolean },
  relTarget: string,
  mode: 'read' | 'write'
): Promise<string> {
  if (!relTarget || relTarget.split(/[\\/]/).includes('..')) throw new Error(`非法路径: ${relTarget}`);
  const rootReal = await realpath(projectRoot);
  let cursor = path.resolve(rootReal, relTarget);
  const rest: string[] = [];
  while (true) {
    try { await lstat(cursor); cursor = path.resolve(await realpath(cursor), ...rest.reverse()); break; }
    catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
      rest.push(path.basename(cursor));
      cursor = path.dirname(cursor);
    }
  }
  if (cursor !== rootReal && !cursor.startsWith(rootReal + path.sep)) {
    throw new Error('安全阻断：禁止访问当前项目工作区以外路径');
  }
  if (mode === 'read' && /\.(png|jpe?g|webp)$/i.test(cursor) && !roleSpec.visionAccess) {
    throw new Error('账单保护：请读取同目录下的 .digest.md 文本摘要，当前角色未开启原图直读');
  }
  const scopes = mode === 'write' ? roleSpec.writeDirs : [...roleSpec.readDirs, ...roleSpec.writeDirs];
  const allowed = scopes.some(d => cursor === path.join(rootReal, d) || cursor.startsWith(path.join(rootReal, d) + path.sep));
  if (!allowed) throw new Error(`最小权限阻断：角色无权${mode === 'write' ? '写入' : '读取'} ${relTarget}`);
  return cursor;
}

// 3. 对接只读 docker-socket-proxy 的双态安全沙箱管理器（消灭 0777 目录与孤儿预览容器）
export class SocketProxySandboxManager {
  private idleCalcIds: string[] = [];
  constructor(private dockerHttpBase = process.env.DOCKER_PROXY_HOST || 'http://socket-proxy:2375') {}

  private async dockerApi(pathname: string, init?: RequestInit) {
    const r = await fetch(`${this.dockerHttpBase}${pathname}`, init);
    if (!r.ok) throw new Error(`DockerProxy ${pathname} -> HTTP ${r.status}`);
    return r;
  }

  // 创建完全断网、65534 非特权 UID、无宿主机卷挂载的计算沙箱容器
  async createLockedCalcContainer(): Promise<string> {
    const r = await this.dockerApi('/containers/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        Image: 'crewos/sandbox-py-node:latest',
        Cmd: ['sleep', 'infinity'],
        User: '65534:65534',
        Labels: { 'crewos.managed': 'true', 'crewos.kind': 'calc_pool' },
        HostConfig: {
          NetworkMode: 'none',
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          Memory: 512 * 1024 * 1024,
          NanoCpus: 1_000_000_000,
          PidsLimit: 64,
          Tmpfs: { '/work': 'rw,nosuid,nodev,size=128m' },
        },
      }),
    });
    const { Id } = await r.json() as { Id: string };
    await this.dockerApi(`/containers/${Id}/start`, { method: 'POST' });
    return Id;
  }

  // 通过内存 Tar 流向 65534 无网沙箱传入脚本与数据并取回结果（全程零宿主机卷挂载、零 0777 权限）
  async execInCalcPool(inputTar: Buffer, cmd: string[], timeoutMs = 45_000): Promise<{ stdout: string; outTar: Buffer }> {
    const cid = this.idleCalcIds.pop() || await this.createLockedCalcContainer();
    const runDir = `/work/${crypto.randomUUID().slice(0, 8)}`;
    let tainted = false;
    try {
      await this.runExecInContainer(cid, ['mkdir', '-p', `${runDir}/in`, `${runDir}/out`], 5_000);
      await this.dockerApi(`/containers/${cid}/archive?path=${encodeURIComponent(`${runDir}/in`)}`, {
        method: 'PUT', headers: { 'content-type': 'application/x-tar' }, body: inputTar,
      });
      const stdout = await this.runExecInContainer(cid, ['sh', '-c', `cd ${runDir}/in && OUT_DIR=${runDir}/out ${cmd.join(' ')}`], timeoutMs);
      const outRes = await this.dockerApi(`/containers/${cid}/archive?path=${encodeURIComponent(`${runDir}/out`)}`);
      const outTar = Buffer.from(await outRes.arrayBuffer());
      return { stdout, outTar };
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      if (tainted) {
        await this.dockerApi(`/containers/${cid}?force=true`, { method: 'DELETE' }).catch(() => {});
      } else {
        await this.runExecInContainer(cid, ['rm', '-rf', runDir], 5_000).catch(() => {});
        this.idleCalcIds.push(cid);
      }
    }
  }

  private async runExecInContainer(cid: string, cmd: string[], timeoutMs: number): Promise<string> {
    const createRes = await this.dockerApi(`/containers/${cid}/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ AttachStdout: true, AttachStderr: true, Cmd: cmd }),
    });
    const { Id: execId } = await createRes.json() as { Id: string };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const startRes = await this.dockerApi(`/exec/${execId}/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ Detach: false, Tty: false }),
        signal: ctrl.signal,
      });
      const output = await startRes.text();
      const inspectRes = await this.dockerApi(`/exec/${execId}/json`);
      const { ExitCode } = await inspectRes.json() as { ExitCode: number };
      if (ExitCode !== 0) throw new Error(`沙箱命令退出码 ${ExitCode}: ${output.slice(-400)}`);
      return output;
    } finally {
      clearTimeout(timer);
    }
  }

  // 经 release:true 真人关口授权后启动带 TTL 租约标签的隔离预览容器 + 定期清扫到期孤儿容器
  async launchLeasedPreview(projectId: string, appTar: Buffer, leaseMinutes = 30): Promise<string> {
    const leaseUntil = String(Math.floor(Date.now() / 1000) + leaseMinutes * 60);
    const r = await this.dockerApi('/containers/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        Image: 'crewos/sandbox-py-node:latest',
        Cmd: ['sh', '-c', 'cd /work/app && npm start'],
        User: '65534:65534',
        Labels: {
          'crewos.managed': 'true',
          'crewos.kind': 'preview',
          'crewos.project_id': projectId,
          'crewos.lease_until': leaseUntil,
        },
        HostConfig: {
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          Memory: 512 * 1024 * 1024,
          Tmpfs: { '/work': 'rw,nosuid,nodev,size=256m' },
        },
      }),
    });
    const { Id } = await r.json() as { Id: string };
    await this.dockerApi(`/containers/${Id}/start`, { method: 'POST' });
    await this.dockerApi(`/containers/${Id}/archive?path=%2Fwork`, {
      method: 'PUT', headers: { 'content-type': 'application/x-tar' }, body: appTar,
    });
    return Id;
  }

  async sweepExpiredPreviewContainers() {
    const res = await this.dockerApi(
      `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ label: ['crewos.managed=true', 'crewos.kind=preview'] }))}`
    );
    const list = await res.json() as Array<{ Id: string; Labels: Record<string, string> }>;
    const nowSec = Math.floor(Date.now() / 1000);
    for (const c of list) {
      const leaseUntil = Number(c.Labels['crewos.lease_until'] || 0);
      if (leaseUntil > 0 && nowSec > leaseUntil) {
        await this.dockerApi(`/containers/${c.Id}?force=true`, { method: 'DELETE' }).catch(() => {});
      }
    }
  }
}

// 4. CC Switch 风格多供应商熔断与自动故障转移网关 (429/5xx 自动半开切备用通道)
export class FailoverModelProxy {
  private failures = new Map<string, { count: number; openUntil: number }>();

  async routeCompletionWithFailover<T>(
    candidates: Array<{ providerId: string; call: () => Promise<T> }>
  ): Promise<{ data: T; providerUsed: string; failoverCount: number }> {
    let failoverCount = 0;
    let lastErr: unknown;
    for (const item of candidates) {
      const state = this.failures.get(item.providerId);
      if (state && Date.now() < state.openUntil) {
        failoverCount++;
        continue; // 熔断器开启中，直接切备用供应商
      }
      try {
        const data = await item.call();
        this.failures.delete(item.providerId);
        return { data, providerUsed: item.providerId, failoverCount };
      } catch (err: any) {
        lastErr = err;
        const nextCount = (state?.count || 0) + 1;
        this.failures.set(item.providerId, {
          count: nextCount,
          openUntil: nextCount >= 2 ? Date.now() + 60_000 : 0,
        });
        failoverCount++;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('全部候选模型通道均不可用');
  }
}
```


---

## 5. 流程路线四：唯一飞书文档乐观锁同步、画板幂等制图与局部手术


> **代码清单 · TypeScript · apps/server/src/gateway/feishu-doc-sync.ts & memory/board-and-surgery.ts**

```typescript
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function splitAnchoredSections(markdown: string) {
  const chunks = markdown.split(/^(?=##\s+)/m).filter(s => s.trim());
  const counter = new Map<string, number>();
  return chunks.map(raw => {
    const first = raw.split('\n', 1)[0].trim();
    const title = first.startsWith('## ') ? first.slice(3).trim() : '概览导读';
    const n = (counter.get(title) || 0) + 1;
    counter.set(title, n);
    return {
      anchorKey: `${title}#${n}`,
      title,
      raw,
      sha256: createHash('sha256').update(raw).digest('hex'),
    };
  });
}

// 1. 唯一飞书文档乐观锁删旧插新 + 结构化画板图表幂等渲染（断网重跑绝不产生重复块）
export async function syncDocxWithOptimisticLock(deps: any, params: {
  project: any; artifactId: string; markdown: string; version: number;
}) {
  const binding = deps.db.getDocBinding(params.project.id, params.artifactId);
  const nextSections = splitAnchoredSections(params.markdown);

  if (binding) {
    const remoteRev = await deps.docxEngine.fetchRemoteRevisionId(binding.feishu_doc_id);
    // 乐观锁拦截：若人类刚在飞书文档手敲改了字，立即停写并弹 C-13 冲突合并选择卡
    if (remoteRev > binding.last_doc_rev_id) {
      await deps.cards.sendDocConflictCard(params.project, {
        feishuDocId: binding.feishu_doc_id, localRev: binding.last_doc_rev_id, remoteRev,
      });
      return { status: 'conflict_paused' as const };
    }
  }

  const docId = binding?.feishu_doc_id ?? await deps.docxEngine.createDocWithChatPerm(
    `【${params.project.title}】方案与交付报告`, params.project.feishu_chat_id
  );
  const prevSections: Array<{ anchorKey: string; sha256: string; blockIds: string[] }> =
    binding ? JSON.parse(binding.section_map_json) : [];
  const diagramMap: Record<string, { sha256: string; boardBlockId: string }> =
    binding ? JSON.parse(binding.diagram_hashes_json) : {};

  const updatedSections = [];
  for (const sec of nextSections) {
    const old = prevSections.find(p => p.anchorKey === sec.anchorKey);
    if (old && old.sha256 === sec.sha256) {
      updatedSections.push(old); // 未改动章节零 API 操作，100% 保住同事划词评论
      continue;
    }
    // 关键纪律：先按 old.blockIds 批量删除旧块，再在原锚点索引位插入新块，严防重复追加！
    const insertIdx = await deps.docxEngine.deleteBlocksAndResolveIndex(docId, old?.blockIds || []);
    const blockIds = await deps.docxEngine.insertMarkdownWithDiagrams(docId, insertIdx, sec.raw, {
      diagramCache: diagramMap,
      renderBoardViaCli: async (diagramKey: string, dslKind: 'mermaid' | 'vega-lite', dslCode: string) => {
        const dslHash = createHash('sha256').update(dslCode).digest('hex');
        if (diagramMap[diagramKey]?.sha256 === dslHash) return diagramMap[diagramKey].boardBlockId;
        // 调用飞书官方 @larksuite/cli 将结构化 Mermaid/Vega 代码渲染为原生高清画板/图片块
        const { stdout } = await execFileAsync('lark-cli', [
          'docx', 'insert-diagram', '--doc', docId, '--kind', dslKind, '--stdin',
        ], { input: dslCode } as any);
        const boardBlockId = JSON.parse(stdout).blockId;
        diagramMap[diagramKey] = { sha256: dslHash, boardBlockId };
        return boardBlockId;
      },
    });
    updatedSections.push({ anchorKey: sec.anchorKey, sha256: sec.sha256, blockIds });
  }

  for (const gone of prevSections.filter(p => !nextSections.some(n => n.anchorKey === p.anchorKey))) {
    await deps.docxEngine.deleteBlocksAndResolveIndex(docId, gone.blockIds);
  }

  const newRev = await deps.docxEngine.fetchRemoteRevisionId(docId);
  deps.db.saveDocBinding(params.project.id, params.artifactId, {
    feishuDocId: docId, version: params.version, revId: newRev,
    sectionMap: updatedSections, diagramMap,
  });
  return { status: 'synced' as const, docId };
}

// 2. 划词批注物理切片局部修订（强制核验其余全部章节 SHA256 一字未改）
export async function surgicalPatchSectionByComment(deps: any, req: {
  projectId: string; artifactId: string; anchorKey: string; quote: string; instruction: string; agentId: string;
}) {
  const fullMd = await deps.artifacts.readLatest(req.projectId, req.artifactId);
  const sections = splitAnchoredSections(fullMd);
  const idx = sections.findIndex(s => s.anchorKey === req.anchorKey || s.raw.includes(req.quote));
  if (idx < 0) throw new Error(`未找到批注锚定章节: ${req.anchorKey}`);

  const patchedRaw = await deps.openclawBridge.reviseIsolatedSlice({
    agentId: req.agentId,
    sliceMarkdown: sections[idx].raw,
    quote: req.quote,
    instruction: req.instruction,
  });

  const merged = sections.map((s, i) => (i === idx ? patchedRaw.trim() + '\n\n' : s.raw)).join('');
  const afterSplits = splitAnchoredSections(merged);
  for (let i = 0; i < sections.length; i++) {
    if (i !== idx && afterSplits[i]?.sha256 !== sections[i].sha256) {
      throw new Error('物理切片守卫拦截：局部修订波及了非授权章节，已拒绝落盘');
    }
  }
  return await deps.artifacts.commitRevision(req.projectId, req.artifactId, merged, 'doc_comment_surgery');
}
```


---

## 6. 流程路线五 & 六：实战安全防线、Promptfoo 飞轮与优雅启停


> **代码清单 · TypeScript · safe-fetch.ts, pack-validator.ts, promptfoo-runner.ts & graceful-lifecycle.ts**

```typescript
import dns from 'node:dns/promises';
import net from 'node:net';

// ==================== 1. 兼容国内 Fake-IP 透明代理环境的 DoH 防 SSRF 安全抓取器 ====================
function isPrivateOrReservedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    return (
      p[0] === 10 ||
      p[0] === 127 ||
      p[0] === 0 ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 169 && p[1] === 254) || // 拦截云厂商 169.254.169.254 元数据接口
      (p[0] === 100 && p[1] >= 64 && p[1] <= 127)
    );
  }
  const low = ip.toLowerCase();
  return low === '::1' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80');
}

function isFakeIpRange(ip: string): boolean {
  if (!net.isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 198 && (b === 18 || b === 19); // Clash / Surge 透明代理标准 Fake-IP 段 198.18.0.0/15
}

async function resolveAuthoritativeIpsViaDoh(hostname: string): Promise<string[]> {
  const dohUrl = `https://dns.alidns.com/resolve?name=${encodeURIComponent(hostname)}&type=1`;
  const r = await fetch(dohUrl, { headers: { accept: 'application/dns-json' } });
  const data = await r.json() as { Answer?: Array<{ type: number; data: string }> };
  return (data.Answer || []).filter(a => a.type === 1 || a.type === 28).map(a => a.data);
}

export async function safePublicFetch(rawUrl: string, maxRedirects = 4): Promise<Response> {
  let current = new URL(rawUrl);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!['http:', 'https:'].includes(current.protocol)) throw new Error('仅允许 HTTP/HTTPS 协议');
    if (net.isIP(current.hostname) && (isPrivateOrReservedIp(current.hostname) || isFakeIpRange(current.hostname))) {
      throw new Error(`SSRF 拦截：禁止直接请求内网或保留 IP ${current.hostname}`);
    }
    const localAddrs = (await dns.lookup(current.hostname, { all: true })).map(x => x.address);
    for (const addr of localAddrs) {
      if (isFakeIpRange(addr)) {
        // 处于国内透明代理 Fake-IP 模式：通过加密 DoH 查询真实权威 IP 二次核验，不误杀正常公网域名！
        const realIps = await resolveAuthoritativeIpsViaDoh(current.hostname);
        if (!realIps.length || realIps.some(isPrivateOrReservedIp)) {
          throw new Error(`SSRF DoH 拦截：域名 ${current.hostname} 解析指向内网或空地址`);
        }
      } else if (isPrivateOrReservedIp(addr)) {
        throw new Error(`SSRF 拦截：域名 ${current.hostname} 解析指向内网地址 ${addr}`);
      }
    }
    const resp = await fetch(current, { redirect: 'manual' });
    if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
      current = new URL(resp.headers.get('location')!, current);
      continue;
    }
    return resp;
  }
  throw new Error('重定向跳数超过安全上限');
}

// ==================== 2. 反空壳 SKILL.md 硬门禁质检器 + Promptfoo 考题导出与发版锁 ====================
export function assertNonHollowSkillMarkdown(skillSlug: string, md: string) {
  const requiredHeadings = ['## 触发条件', '## 执行步骤', '## 正反例对照', '## 交付验收清单'];
  for (const h of requiredHeadings) {
    if (!md.includes(h)) {
      throw new Error(`反空壳门禁拒绝 [${skillSlug}]：缺少必填章节「${h}」`);
    }
  }
  const strippedInlineCode = md.replace(/`[^`]+`/g, '');
  if (/^\s*(TODO|FIXME|TBD)\b|待补充|此处省略/im.test(strippedInlineCode) || md.trim().length < 500) {
    throw new Error(`反空壳门禁拒绝 [${skillSlug}]：内容少于500字或残留未完成占位符，禁止空壳技能入仓`);
  }
}

export async function exportRejectToPromptfoo(db: any, candidateId: string, yamlConfigPath: string) {
  const row = db.prepare('SELECT * FROM eval_candidates WHERE id = ?').get(candidateId);
  if (!row) throw new Error(`未找到考题候选记录: ${candidateId}`);
  const yamlSnippet = [
    `  - description: "线上打回回归 [${row.project_id}/${row.failed_node_id}]: ${row.human_reject_reason.replace(/"/g, "'")}"`,
    `    vars:`,
    `      demand: ${JSON.stringify(row.demand_snapshot)}`,
    `    assert:`,
    `      - type: llm-rubric`,
    `        threshold: 0.88`,
    `        value: ${JSON.stringify(`必须满足人工验收纠正要求：${row.human_reject_reason}`)}`,
  ].join('\n');
  const { appendFile } = await import('node:fs/promises');
  await appendFile(yamlConfigPath, `\n${yamlSnippet}\n`, 'utf8');
  db.prepare('UPDATE eval_candidates SET exported_to_yaml = 1 WHERE id = ?').run(candidateId);
}

export async function runEvalGate(db: any, packDir: string, packId: string, version: string, packHash: string) {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const outJson = `${packDir}/.eval-result.json`;
  await run('npx', ['promptfoo', 'eval', '-c', `${packDir}/evals/promptfooconfig.yaml`, '-o', outJson]);
  const { readFile } = await import('node:fs/promises');
  const report = JSON.parse(await readFile(outJson, 'utf8'));
  const allPassed = report.results?.stats?.failures === 0;
  db.prepare('UPDATE crew_packs SET eval_passed = ?, eval_report_json = ? WHERE pack_id = ? AND version = ? AND pack_hash = ?')
    .run(allPassed ? 1 : 0, JSON.stringify(report.results?.stats ?? {}), packId, version, packHash);
  return { allPassed, stats: report.results?.stats };
}

export function assertCanPublishCrewPack(packRecord: {
  packHash: string; lastEvalHash: string; evalPassed: boolean; antiHollowPassed: boolean;
}) {
  if (!packRecord.antiHollowPassed) throw new Error('发版锁拦截：存在未通过反空壳质检的 SKILL.md');
  if (!packRecord.evalPassed || packRecord.packHash !== packRecord.lastEvalHash) {
    throw new Error('发版锁拦截：当前包哈希尚未通过 100% Promptfoo 回归评测，物理禁止发版');
  }
}

// ==================== 3. 单调递增 seq 增量 SSE (静置 CPU < 1%) 与 :4871 独立源 CSP 预览网关 ====================
export function streamIncrementalEvents(db: any, eventBus: EventTarget, req: any, res: any) {
  const sinceSeq = Number(req.headers['last-event-id'] || req.query?.sinceSeq || 0);
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
  const missed = db.prepare('SELECT seq, kind, payload_json FROM project_events WHERE seq > ? ORDER BY seq ASC LIMIT 200').all(sinceSeq);
  for (const ev of missed) {
    res.write(`id: ${ev.seq}\nevent: ${ev.kind}\ndata: ${ev.payload_json}\n\n`);
  }
  const onLiveEvent = (e: any) => {
    const { seq, kind, payloadJson } = e.detail;
    res.write(`id: ${seq}\nevent: ${kind}\ndata: ${payloadJson}\n\n`);
  };
  eventBus.addEventListener('crew_event', onLiveEvent);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => {
    clearInterval(keepAlive);
    eventBus.removeEventListener('crew_event', onLiveEvent);
  });
}

export function setIsolatedPreviewSecurityHeaders(res: any) {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors http://127.0.0.1:4870 http://localhost:4870;"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

// ==================== 4. SIGTERM 25s 优雅停机排空与 SQLite WAL 截断刷盘 ====================
export function registerGracefulShutdown(deps: {
  httpServer: any; feishuWs: any; inFlightSet: Set<Promise<any>>; sandboxMgr: any; db: any;
}) {
  let shuttingDown = false;
  const shutdown = async (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await deps.feishuWs.close();                 // 1. 先停收新飞书长连接事件
    deps.httpServer.close();                     // 2. 停收新 HTTP 请求
    await Promise.race([                         // 3. 最多等待 25s 让在途原子步骤安全写完书签
      Promise.allSettled([...deps.inFlightSet]),
      new Promise(r => setTimeout(r, 25_000)),
    ]);
    await deps.sandboxMgr.cleanupPoolOnExit();   // 4. 清理临时计算容器池
    deps.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;'); // 5. 截断合并 WAL 日志防膨胀
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}
```


---

## 7. 流程路线七：三层独立空间、双栖调本体围栏、可复现打包与报错自愈

以下代码完整实现开放生态与持续在线演进的四项核心能力：① 角色三层物理隔离与单主控切分身时的私有 `scratch/` 目录重绑定；② 线上管家 Bot 与本地 Coding Agent 共用的 `OntologyFence`（锁死只准改角色本体、零内核触碰）；③ `crewpack pack / doctor` 跨环境 100% 复现预检；④ `IncidentHealer` 10 分钟滑窗聚合告警与一键热修自愈闭环。


> **代码清单 · TypeScript · access-guard.ts, ontology-fence.ts, pack-doctor.ts & incident-healer.ts**

```typescript
import { createHash } from 'node:crypto';
import { mkdir, realpath, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';

// ==================== 1. 角色三层物理独立空间挂载器（支持多子 Agent 与单主控动态切角色分身） ====================
export async function prepareRoleIsolatedContext(params: {
  repoRoot: string; packId: string; projectId: string; roleId: string;
}) {
  // 层 1：只读母包角色定义层（严禁运行期写入）
  const readonlyRoleTemplateDir = path.resolve(params.repoRoot, 'crews', params.packId, 'roles', params.roleId);
  // 层 2：跨项目角色长期专属家园（独立会话库 + 独立编译型 memory-wiki Vault）
  const persistentAgentHomeDir = path.resolve(params.repoRoot, 'data', 'agent-homes', params.packId, params.roleId);
  // 层 3：本项目内该角色独占的私有草稿桌面（其他角色既不可读也不可写，防半成品思路污染）
  const projectPrivateScratchDir = path.resolve(
    params.repoRoot, 'workspace', params.projectId, 'roles', params.roleId, 'scratch'
  );
  // 跨角色唯一正式契约交接区
  const sharedArtifactsDir = path.resolve(params.repoRoot, 'workspace', params.projectId, 'artifacts');

  await mkdir(persistentAgentHomeDir, { recursive: true });
  await mkdir(projectPrivateScratchDir, { recursive: true });
  await mkdir(sharedArtifactsDir, { recursive: true });

  return {
    readonlyRoleTemplateDir,
    persistentAgentHomeDir,
    defaultCwd: projectPrivateScratchDir, // 即使单入口动态切角色，cwd 亦强制切换至当前角色私有 scratch/
    sharedArtifactsDir,
  };
}

// ==================== 2. 双栖交互微调硬围栏：只准改角色本体资产，物理禁止触碰冻结平台内核 ====================
const ALLOWED_ONTOLOGY_EXTS = new Set(['.yaml', '.yml', '.md', '.json', '.png', '.svg']);

export async function applyOntologyPatchWithFence(params: {
  repoRoot: string;
  packId: string;
  sourceChannel: 'admin_bot_online' | 'local_coding_agent' | 'incident_hotfix';
  operatorId: string;
  mutations: Array<{ relPathInPack: string; nextContent: string }>;
  db: any;
}) {
  const crewsRootReal = await realpath(path.resolve(params.repoRoot, 'crews'));
  const targetPackRoot = path.resolve(crewsRootReal, params.packId);
  if (!targetPackRoot.startsWith(crewsRootReal + path.sep)) {
    throw new Error('OntologyFence 拦截：目标团队包路径越界');
  }

  const touched: string[] = [];
  for (const m of params.mutations) {
    if (m.relPathInPack.split(/[\\/]/).includes('..')) {
      throw new Error(`OntologyFence 拦截：禁止路径穿越 ${m.relPathInPack}`);
    }
    const ext = path.extname(m.relPathInPack).toLowerCase();
    if (!ALLOWED_ONTOLOGY_EXTS.has(ext)) {
      throw new Error(`OntologyFence 拦截：团队包内严禁写入可执行代码或未知后缀 (${ext})`);
    }
    const absTarget = path.resolve(targetPackRoot, m.relPathInPack);
    if (!absTarget.startsWith(targetPackRoot + path.sep)) {
      throw new Error('OntologyFence 拦截：严禁修改 packages/* 或 apps/* 等冻结平台内核文件！');
    }
    await mkdir(path.dirname(absTarget), { recursive: true });
    await writeFile(absTarget, m.nextContent, 'utf8');
    touched.push(m.relPathInPack);
  }

  const commitId = `tune_${crypto.randomUUID().slice(0, 10)}`;
  params.db.prepare(
    'INSERT INTO ontology_tuning_commits VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)'
  ).run(commitId, params.packId, params.sourceChannel, params.operatorId, JSON.stringify(touched), 'prev', 'next', new Date().toISOString());
  return { commitId, touchedFiles: touched, kernelFilesTouched: 0 };
}

// ==================== 3. 开放生态跨环境 100% 复现预检器 (npx crewpack doctor) ====================
export interface EnvironmentContract {
  crewosCompat: string;
  requiredModelCapabilities: Record<string, Array<'tool_use' | 'vision' | 'reasoning' | 'structured_output'>>;
  requiredMcpTools: string[];
  sandboxProfile?: string;
}

export async function doctorCheckPackReproducibility(contract: EnvironmentContract, hostEnv: {
  configuredModelTiers: Record<string, string[]>;
  registeredMcpTools: string[];
  dockerProxyHealthy: boolean;
}) {
  const issues: string[] = [];
  for (const [tier, reqCaps] of Object.entries(contract.requiredModelCapabilities)) {
    const hostCaps = hostEnv.configuredModelTiers[tier] || [];
    const missing = reqCaps.filter(c => !hostCaps.includes(c));
    if (missing.length) {
      issues.push(`模型档位 [${tier}] 缺少能力特征: ${missing.join(', ')}（请在 CC Switch 绑定兼容模型）`);
    }
  }
  for (const tool of contract.requiredMcpTools) {
    if (!hostEnv.registeredMcpTools.includes(tool)) {
      issues.push(`缺少必需内置/MCP 工具: ${tool}`);
    }
  }
  if (contract.sandboxProfile && !hostEnv.dockerProxyHealthy) {
    issues.push(`团队包依赖安全沙箱 [${contract.sandboxProfile}]，但当前 docker-socket-proxy 未就绪`);
  }
  return { reproducible: issues.length === 0, issues };
}

// ==================== 4. 线上异常 10 分钟滑窗聚合 Notify 与自动诊断热修器 (IncidentHealer) ====================
export class IncidentHealer {
  constructor(private db: any, private adminBot: any, private diagnostician: any) {}

  async reportAndDiagnose(ev: {
    severity: 'P0' | 'P1' | 'P2';
    module: string;
    packId: string;
    projectId: string;
    nodeId: string;
    errorCode: string;
    errorDetail: string;
    spanSnapshot: unknown;
  }) {
    const fingerprint = createHash('sha256')
      .update(`${ev.severity}:${ev.module}:${ev.packId}:${ev.nodeId}:${ev.errorCode}`)
      .digest('hex')
      .slice(0, 16);

    const now = new Date();
    const existing = this.db.prepare('SELECT * FROM incident_alerts WHERE fingerprint = ?').get(fingerprint);

    // 10 分钟滑动窗口内同类报错：仅递增次数并原位刷新已有告警卡，绝不刷屏轰炸管理员！
    if (existing && now.getTime() - Date.parse(existing.window_start_at) < 10 * 60_000) {
      this.db.prepare('UPDATE incident_alerts SET occurrence_count = occurrence_count + 1, updated_at = ? WHERE fingerprint = ?')
        .run(now.toISOString(), fingerprint);
      await this.adminBot.patchIncidentCount(existing.notify_card_id, existing.occurrence_count + 1);
      return { deduplicated: true, fingerprint };
    }

    // 落盘故障黑匣子快照，并唤醒只读诊断 Agent 在草稿区拟定角色本体修复补丁
    const bundlePath = `/srv/data/incidents/${fingerprint}-${Date.now()}.json`;
    await mkdir(path.dirname(bundlePath), { recursive: true });
    await writeFile(bundlePath, JSON.stringify(ev, null, 2), 'utf8');

    const diagnosis = await this.diagnostician.proposeOntologyFix({
      packId: ev.packId, nodeId: ev.nodeId, errorDetail: ev.errorDetail, spanSnapshot: ev.spanSnapshot,
    });

    const cardId = await this.adminBot.sendIncidentAutoHealCard({
      fingerprint, severity: ev.severity, projectId: ev.projectId, nodeId: ev.nodeId,
      rootCause: diagnosis.rootCauseSummary, proposedPatch: diagnosis.ontologyMutations,
    });

    this.db.prepare(`
      INSERT OR REPLACE INTO incident_alerts
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'patch_ready', ?)
    `).run(
      fingerprint, ev.severity, ev.packId, ev.projectId, ev.nodeId,
      now.toISOString(), cardId, bundlePath, JSON.stringify(diagnosis.ontologyMutations), now.toISOString()
    );
    return { deduplicated: false, fingerprint, cardId };
  }
}
```


---

## 8. 工程落地排期路线图（4 个可独立验收里程碑）


| 里程碑 | 实施周期 | 核心交付模块 | 可观测硬验收标准（Definition of Done） |
| --- | --- | --- | --- |
| **M1 · 双入口与话题内核** | 第 1～2 周 | SQLite WAL 12张表 + 角色三层独立 scratch/ 空间 + 飞书双 Bot 通道 + 0ms 斜杠拦截 + pi-durable 书签与预算熔断 | 常驻群发需求自动开启话题 Thread，切换角色时 cwd 严格隔离至各自 scratch/；/status /budget /stop 5ms 内零费回执；杀进程重启 0ms 跳过已完成步 |
| **M2 · 多模态、沙箱与文档** | 第 3～4 周 | markitdown 多模态缓存 + Docker Socket Proxy 双态沙箱 + ACP 挂载 Codex/Claude/Hermes + feishu-docx-engine 乐观锁与画板制图 | 群发截图+Excel 在无网 65534 沙箱跑出图表并经 @larksuite/cli 幂等嵌入唯一飞书文档；人工手改文档触发 C-13 合并卡；划词批注局部修改不改坏邻章 |
| **M3 · 指挥台与 Notify 自愈** | 第 5～6 周 | Web 指挥台（W-01～W-12）+ 增量 seq SSE + 双端口 CSP 预览 + Fake-IP DoH 防 SSRF + IncidentHealer 线上报错自愈 | Web 静置 CPU < 1%；同类线上故障 10 分钟滑窗合并为 1 张 A-04 告警卡，点击批准热修补丁后挂起项目当场恢复续跑并自动沉淀考题 |
| **M4 · CrewForge 造队生态** | 第 7～8 周 | CrewForge 四步造队向导（A-01～A-03）+ OntologyFence 围栏 + init/pack/doctor/install 可复现 CLI + 优雅停机 | 新用户通过引导话术打磨生成专属战队包；线上/本地微调 100% 零内核文件改动；导出 .crew.zip 在异机经 crewpack doctor 预检一键复现全绿 |
