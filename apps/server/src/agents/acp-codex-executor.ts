import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { ArtifactDefinition } from '../../../../packages/protocol/src/crew.js';
import type { RoleExecutor, ExecutionResult } from '../engine/workflow.js';
import type { CrewDb } from '../store/db.js';
import { LinuxAcpContainer, stopAcpResources } from './acp-linux-launcher.js';
import { modelBrokerUsageTotals, modelToolDefinitionHash, claimModelBrokerSession, nativeRequestLimitReached, resolveNativeRequestLimit, startModelResponseBroker, type ModelBrokerReceipt, type ModelBrokerPolicy, type ModelResponseBroker } from './model-response-broker.js';
import { RoleToolWorkspace } from './role-tool-workspace.js';
import { loadRoleProfile } from './role-profile.js';
import { RuntimeExecutionError } from './runtime-error.js';
import { readAcpOutput } from './acp-output-reader.js';
import { stageAcpRoleBootstrap } from './acp-role-bootstrap.js';
import { createAcpSocketDirectory, type AcpSocketDirectory } from './acp-socket-directory.js';
import { stageAcpOutput } from './acp-output-staging.js';
import { stageAcpBridge } from './acp-bridge-staging.js';
import { stageAcpReadonlyText } from './acp-readonly-staging.js';
import { AcpToolStatusAudit, assertAcpTurnAccounting, canContinueAcpTurn, completeAcpTurns, pinAcpSessionTitle } from './acp-completion-turns.js';
export { readAcpOutput } from './acp-output-reader.js';
/** Fixed catalog identity, not runtime/model admission. Root must separately admit the proven profile. */
export const ACP_LUNA_CODE_MODE_TOOL_HASHES = [
  '0061b60cf589468a241ad5ca0be4e75f10d360e872406d1884cf065b2e19537a',
  'b91c24597c3acf3a1a35d85a764f631374f17c327ede58ce518808aff1e5c24d',
  '470a17716dda55b9aee925b984bfcaefa522e7ce9d007c67b6f014e7004244ab',
] as const;

type ExecuteInput = Parameters<RoleExecutor['execute']>[0];
interface AcpUsageProof { source: 'broker_receipts'; requestKey: string; receiptSha256: string; settled: true; usageComplete: true }
type AcpResult = ExecutionResult & { usageProof: AcpUsageProof };
export function acpRuntimeFailureCode(error: unknown, phase: string, brokerRejection?:string): string {
  const phaseCode = ({container_start:'ACP_CONTAINER_START_FAILED',initialize:'ACP_INITIALIZE_FAILED',
    authenticate:'ACP_AUTHENTICATE_FAILED',session_new:'ACP_SESSION_NEW_FAILED'} as Record<string,string>)[phase] ?? 'ACP_RUNTIME_FAILED';
  if(error instanceof Error && error.message==='ACP_BROKER_REJECTED' && brokerRejection)return brokerRejection;
  return error instanceof Error ? error.message.match(/^([A-Z][A-Z0-9_]+)(?::|$)/)?.[1] ?? phaseCode : phaseCode;
}
/** Keep the exact broker refusal without persisting any request material. */
export function recordAcpBrokerRejection(db: Pick<CrewDb,'emitEvent'>,
  location:{projectId:string;attemptId?:string;nodeId:string;roleId:string},
  snapshot:ReturnType<ModelResponseBroker['snapshot']>|undefined):string|undefined {
  const code=snapshot?.firstRejection ?? snapshot?.lastRejection;
  if(!code || !/^ACP_BROKER_[A-Z_]{1,64}$/.test(code))return undefined;
  const bytes=snapshot?.firstRejection ? snapshot.firstRejectedBodyBytes : snapshot?.rejectedBodyBytes;
  const observedBodyBytes=code==='ACP_BROKER_BODY_TOO_LARGE' && Number.isSafeInteger(bytes)
    && bytes!>0 && bytes!<=256*1024+1 ? bytes : undefined;
  if(location.attemptId)db.emitEvent(location.projectId,'acp_broker_rejection',{
    attemptId:location.attemptId,nodeId:location.nodeId,roleId:location.roleId,code,
    ...observedBodyBytes===undefined?{}:{observedBodyBytes},
  });
  return code;
}
/** Fee settlement is independent of native turn/artifact success. Both resource
 * sides must be quiescent and every dispatched request durably accounted for. */
export async function acpSettledUsageProof(state:{requestKey:string;brokerClosed:boolean;containerClean:boolean;
  receiptFile:string|undefined;receipts:readonly ModelBrokerReceipt[];snapshot:ReturnType<ModelResponseBroker['snapshot']>|undefined}):Promise<AcpUsageProof|undefined>{
  const snapshot=state.snapshot;
  if(!state.brokerClosed||!state.containerClean||!state.receiptFile||!snapshot?.attempted
    ||snapshot.unknown||snapshot.attempted!==snapshot.completed)return undefined;
  const durable=(await readFile(state.receiptFile,'utf8')).trim().split('\n').map(line=>JSON.parse(line) as ModelBrokerReceipt);
  if(modelToolDefinitionHash(durable)!==modelToolDefinitionHash(state.receipts))return undefined;
  const final=[...new Map(durable.map(r=>[r.requestId,r])).values()];
  const integer=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>=0;
  if(final.length!==snapshot.attempted||new Set(final.map(r=>r.ordinal)).size!==final.length
    ||final.some(r=>!integer(r.ordinal)||r.ordinal<1||r.ordinal>final.length||r.status!=='completed'||r.usageComplete!==true
      ||r.usageSource!=='vendor_list_cost'||r.provider!=='opencode-go'||r.model!=='gpt-6-luna'
      ||typeof r.costUsd!=='number'||!Number.isFinite(r.costUsd)||r.costUsd<0
      ||!integer(r.inputTokens)||!integer(r.outputTokens)||!integer(r.cacheReadTokens)||r.cacheReadTokens>r.inputTokens))return undefined;
  if(Math.abs(final.reduce((n,r)=>n+r.costUsd!,0)-snapshot.costUsd)>1e-12)return undefined;
  return {source:'broker_receipts',requestKey:state.requestKey,receiptSha256:modelToolDefinitionHash(durable),settled:true,usageComplete:true};
}
export interface AcpExternalContext {
  prompt: string; outputs: ArtifactDefinition[];
  /** Captured before dispatch by the shared context builder, never recomputed after edits. */
  assertChanged(artifacts: Readonly<Record<string, string>>): void;
}
export interface AcpCodexOptions {
  apiKey: string;
  nodeModulesPath: string;
  bridgeScript: string;
  policy: Extract<ModelBrokerPolicy, { mode: 'native-tools' }>;
  contextBuilder(input: ExecuteInput): Promise<AcpExternalContext>;
  onReceipt?(input: ExecuteInput, receipt: ModelBrokerReceipt): Promise<void>;
  maxRequests?: number;
  maxRequestBytes?: number;
  maxOutputTokens?: number;
  requestReserveUsd?: number;
  fetchImpl?: typeof fetch;
}

/** Invoked only behind the durable runtime wrapper; no fallback and no process auth inheritance. */
export class AcpCodexExecutor implements RoleExecutor {
  constructor(readonly db: CrewDb, readonly options: AcpCodexOptions) {}
  async execute(input: ExecuteInput): Promise<AcpResult> {
    const { project, pack, node, workspace } = input;
    let broker: Awaited<ReturnType<typeof startModelResponseBroker>> | undefined;
    let container: LinuxAcpContainer | undefined;
    let socketDirectory: AcpSocketDirectory | undefined;
    let connection: ReturnType<ReturnType<typeof client>['connect']> | undefined;
    let sessionId: string | undefined;
    let draftSource: { root:string; outputs:ArtifactDefinition[]; tools:RoleToolWorkspace } | undefined;
    let cleanupVerified = true;
    let brokerClosed = true, stopPromise:Promise<void>|undefined, abortListener:(()=>void)|undefined;
    let violation: string | undefined;
    let phase = 'prepare';
    let effectiveMaxRequests: number | undefined;
    const toolLimit = new AbortController();
    const toolIds = new Set<string>();
    const toolAudit = new AcpToolStatusAudit(); let promptOrdinal = 0;
    const receipts: ModelBrokerReceipt[] = [];
    let receiptFile: string | undefined;
    const duration = AbortSignal.timeout(node.agentLimits?.maxDurationMs ?? 300_000);
    const signal = AbortSignal.any([input.signal, duration, toolLimit.signal]);
    const totals = () => {
      const {providerInputTokens:_raw,...workflow}=modelBrokerUsageTotals(receipts);return workflow;
    };
    const stop = ():Promise<void> => {
      stopPromise??=(async()=>{
        const result=await stopAcpResources({closeBroker:async()=>{await broker?.close();},
          stopContainer:async()=>{await container?.stop();},
          ...(sessionId&&connection?{notifyCancel:()=>connection!.agent.notify(methods.agent.session.cancel,{sessionId:sessionId!})}:{})});
        brokerClosed=result.brokerClosed;cleanupVerified=result.containerClean;
        if (socketDirectory) {
          try { if (!await socketDirectory.cleanup(result)) cleanupVerified = false; }
          catch { cleanupVerified = false; }
        }
      })();return stopPromise;
    };
    const usageProof = async (): Promise<AcpUsageProof | undefined> => {
      return acpSettledUsageProof({requestKey:input.idempotencyKey,brokerClosed,containerClean:cleanupVerified,
        receiptFile,receipts,snapshot:broker?.snapshot()});
    };
    try {
      signal.throwIfAborted();
      const runtimeAttempt = (input as ExecuteInput & { runtimeAttempt?: { attemptId:string; markDispatched():void } }).runtimeAttempt;
      if (!runtimeAttempt || typeof runtimeAttempt.markDispatched !== 'function') throw new Error('ACP_RUNTIME_ATTEMPT_REQUIRED');
      const role = pack.manifest.roles.find(r => r.id === node.role);
      if (process.platform !== 'linux' || role?.runtime !== 'acp:codex' || !node.outputs?.length) throw new Error('ACP_NODE_UNSUPPORTED');
      if(node.agentLimits?.maxToolCalls!==undefined)throw new Error('ACP_TOOL_CALL_LIMIT_UNSUPPORTED');
      if (this.options.policy.mode !== 'native-tools') throw new Error('ACP_NATIVE_POLICY_REQUIRED');
      effectiveMaxRequests = resolveNativeRequestLimit(this.options.maxRequests, node.agentLimits?.maxRounds);
      const context = await this.options.contextBuilder(input);
      if (!context.prompt.trim() || Buffer.byteLength(context.prompt) > 256*1024
        || context.outputs.length !== node.outputs.length || new Set(context.outputs.map(o => o.id)).size !== context.outputs.length
        || context.outputs.some(o => !node.outputs!.includes(o.id) || pack.manifest.artifacts.find(a => a.id === o.id)?.path !== o.path)) throw new Error('ACP_CONTEXT_INVALID');
      const key = createHash('sha256').update(input.idempotencyKey).digest('hex');
      const parent = await assertSafePath(workspace.scratchDir, '.acp-attempts');
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const stage = await assertSafePath(workspace.scratchDir, path.join('.acp-attempts', key));
      await mkdir(stage, { mode: 0o700 }); // Existing attempts are deliberately never reused here.
      const mounts = Object.fromEntries(['inputs','skills','wiki','outputs','scratch'].map(k => [k, path.join(stage,k)])) as Record<'inputs'|'skills'|'wiki'|'outputs'|'scratch',string>;
      for (const [scope,dir] of Object.entries(mounts)) { await mkdir(dir); await chmod(dir, ['outputs','scratch'].includes(scope) ? 0o777 : 0o755); }
      const tools = new RoleToolWorkspace(workspace, pack, node); await tools.prepare();
      draftSource = {root:mounts.outputs,outputs:context.outputs,tools};
      for (const id of node.dependsOnArtifacts ?? []) await stageAcpReadonlyText(stage, `inputs/${id}.txt`, await tools.readInput(id), 0o644);
      const profile = await loadRoleProfile(pack, role.id);
      const roleBootstrap = await stageAcpRoleBootstrap(stage, profile, {
        packId: pack.manifest.id, packHash: project.pack_hash, outputs: context.outputs,
      });
      for (const id of node.skills ?? []) {
        const skill = profile.skills.find(s => s.id === id); if (!skill) throw new Error('ACP_SKILL_UNDECLARED');
        if (Buffer.byteLength(skill.content) > 60_000) throw new Error('ACP_SKILL_TOO_LARGE');
        await stageAcpReadonlyText(stage, `skills/${id}.md`, skill.content, 0o644);
      }
      // Role-scoped Wiki hits come only from the shared context builder. Do not
      // stage every page or recursively load another role's knowledge.
      for (const a of context.outputs) {
        const target = await assertSafePath(mounts.outputs, a.path); await mkdir(path.dirname(target), { recursive: true, mode: 0o777 });
        // Make only this isolated task tree writable to the subordinate container UID.
        let dir = path.dirname(target); while (dir !== mounts.outputs) { await chmod(dir, 0o777); dir = path.dirname(dir); }
        try { await stageAcpOutput(mounts.outputs, a.path, await tools.readOutput(a.id)); } catch (e) {
          if (!/TOOL_OUTPUT_FILE_MISSING/.test(String(e))) throw e;
        }
      }
      const budgetUsd = Math.min(.3, project.step_limit_usd, project.budget_limit_usd - project.spent_usd, node.agentLimits?.maxCostUsd ?? Infinity);
      receiptFile = path.join(stage, 'receipts.jsonl');
      socketDirectory = await createAcpSocketDirectory();
      const socketRecord = await open(path.join(stage, 'socket-directory.json'), 'wx', 0o600);
      try {
        await socketRecord.writeFile(JSON.stringify({ schemaVersion: 1, directory: socketDirectory.directory, socketPath: socketDirectory.socketPath }) + '\n');
        await socketRecord.sync();
      } finally { await socketRecord.close(); }
      broker = await startModelResponseBroker({ apiKey: this.options.apiKey, sessionId: key,
        policy: this.options.policy, unixSocketPath: socketDirectory.socketPath, budgetUsd,
        maxRequests: effectiveMaxRequests, maxRequestBytes: this.options.maxRequestBytes,
        maxOutputTokens:this.options.maxOutputTokens,
        requestReserveUsd: this.options.requestReserveUsd, fetchImpl: this.options.fetchImpl,
        markDispatched: () => runtimeAttempt.markDispatched(),
        claimSession: () => claimModelBrokerSession(path.join(stage, 'session.claim')),
        readReceipts: async () => receipts,
        recordReceipt: async receipt => {
          receipts.push(receipt);
          await appendFile(receiptFile!, JSON.stringify(receipt) + '\n', { mode: 0o600 });
          const file = await open(receiptFile!, 'r'); try { await file.sync(); } finally { await file.close(); }
          await this.options.onReceipt?.(input, receipt);
        } });
      const bridge = await stageAcpBridge(stage, this.options.bridgeScript);
      container = new LinuxAcpContainer({ profile:'verified-outer-container-code-mode',mounts, roleBootstrap, nodeModulesPath: this.options.nodeModulesPath,
        bridgeScript: bridge.file, bridgeSha256: bridge.sha256, socketPath: socketDirectory.socketPath, capability: broker.capability });
      abortListener=()=>{void stop();};signal.addEventListener('abort',abortListener,{once:true});
      signal.throwIfAborted(); phase = 'container_start'; const child = await container.start(signal);
      child.stderr.resume(); // Never forward native diagnostics or request material into product logs.
      const acp = client({ name: 'CrewOS Linux ACP' });
      acp.onRequest(methods.client.session.requestPermission, () => { violation = 'ACP_PERMISSION_REQUESTED'; return { outcome: { outcome: 'cancelled' } }; });
      for (const method of [methods.client.elicitation.create, methods.client.fs.readTextFile, methods.client.fs.writeTextFile,
        methods.client.terminal.create, methods.client.terminal.output, methods.client.terminal.release,
        methods.client.terminal.waitForExit, methods.client.terminal.kill] as const) acp.onRequest(method, () => {
        violation = 'ACP_CLIENT_METHOD_DENIED'; throw RequestError.methodNotFound(method);
      });
      acp.onNotification(methods.client.session.update, ({ params }) => {
        if (signal.aborted || violation) return;
        if (params.sessionId !== sessionId) violation = 'ACP_SESSION_CROSSING';
        if (params.sessionId !== sessionId) return;
        const metadata = toolAudit.observe(params.update);
        if (metadata) this.db.emitEvent(project.id, 'acp_native_tool_status',
          {nodeId:node.id,roleId:role.id,promptOrdinal,...metadata});
        // Optional ACP usage_update is deliberately not the charge authority.
        if (params.update.sessionUpdate === 'tool_call' && !toolIds.has(params.update.toolCallId)) {
          toolIds.add(params.update.toolCallId);
          if (toolIds.size > 32) { violation = 'ACP_OBSERVED_TOOL_EVENT_LIMIT'; toolLimit.abort(); }
          this.db.emitEvent(project.id, 'agent_tool_call',
            { nodeId: node.id, roleId: role.id, tool: 'acp_native_tool', status: 'observed',
              remoteToolIdSha256: createHash('sha256').update(params.update.toolCallId).digest('hex') });
        }
      });
      // Node's stream/web and SDK DOM stream declarations describe the same
      // byte stream with different generic variance under the pinned SDK.
      connection = acp.connect(ndJsonStream(Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as Parameters<typeof ndJsonStream>[1]));
      const request = { cancellationSignal: signal, stopWaitingOnCancel: true };
      phase = 'initialize'; const initialized = await connection.agent.request(methods.agent.initialize,
        { protocolVersion: PROTOCOL_VERSION, clientCapabilities: { auth: { _meta: { gateway: true } } }, clientInfo: { name:'CrewOS',version:'0.2.0' } }, request);
      if (initialized.protocolVersion !== PROTOCOL_VERSION || !initialized.authMethods?.some(m => m.id === 'gateway')) throw new Error('ACP_PROTOCOL_UNVERIFIED');
      phase = 'authenticate'; await connection.agent.request(methods.agent.authenticate, { methodId:'gateway', _meta: { gateway: {
        baseUrl: broker.baseUrl, headers: { authorization: `Bearer ${broker.capability}` }, providerName:'CrewOS bounded broker' } } }, request);
      phase = 'session_new'; const session = await connection.agent.request(methods.agent.session.new, { cwd:'/work',mcpServers:[],additionalDirectories:[] }, request);
      sessionId = session.sessionId; if (!sessionId || session.modes?.currentModeId !== 'agent-full-access') throw new Error('ACP_MODE_UNVERIFIED');
      phase = 'session_title'; await pinAcpSessionTitle(sessionId, role.id,
        // Fixed core implements this full-v1 extension; stable SDK exposes its
        // generic RPC overload without enabling the remaining unstable surface.
        params => connection!.agent.request('session/set_title', params, request));
      phase = 'prompt'; await completeAcpTurns({root:mounts.outputs,outputs:context.outputs,initialPrompt:context.prompt,signal,
        sendPrompt:async(text,ordinal)=>{ promptOrdinal=ordinal; if(violation)throw new Error(violation);
          const result=await connection!.agent.request(methods.agent.session.prompt,{sessionId:sessionId!,prompt:[{type:'text',text}]},request);
          if(violation)throw new Error(violation);return result; },
        assertHealthy:()=>assertAcpTurnAccounting(broker!,receipts,receiptFile!),canContinue:()=>!violation&&canContinueAcpTurn(broker!),
        onTurn:value=>this.db.emitEvent(project.id,'acp_prompt_turn',{nodeId:node.id,roleId:role.id,...value,toolStatusCounts:toolAudit.counts()})});
      await stop(); container = undefined;
      const snapshot = broker.snapshot();
      if (!cleanupVerified || snapshot.unknown || snapshot.attempted !== snapshot.completed || !snapshot.attempted) throw new Error('ACP_ACCOUNTING_UNKNOWN');
      phase = 'collect'; const artifacts: Record<string,string> = {};
      for (const a of context.outputs) artifacts[a.id] = await readAcpOutput(mounts.outputs, a.path);
      context.assertChanged(artifacts);
      signal.throwIfAborted();
      for (const [id,body] of Object.entries(artifacts)) await tools.writeOutput(id,body);
      const cost = totals();
      const proof = await usageProof(); if (!proof) throw new Error('ACP_USAGE_PROOF_REQUIRED');
      return { artifacts, ...cost, modelUsed:'gpt-6-luna', usageProof:proof };
    } catch (error) {
      const beforeStop = broker?.snapshot();
      await stop();
      if (cleanupVerified && draftSource) {
        // Failed native files remain isolated drafts for an owner-authorized
        // new attempt. No publication, checkpoint or successful test is implied.
        for (const artifact of draftSource.outputs) {
          try { await draftSource.tools.writeOutput(artifact.id, await readAcpOutput(draftSource.root,artifact.path)); }
          catch { /* Missing/unsafe/invalid files never become reusable draft content. */ }
        }
      }
      const snapshot = broker?.snapshot();
      const proof = await usageProof().catch(() => undefined);
      const outcome = !cleanupVerified || !brokerClosed ? 'unknown' : !snapshot?.attempted ? 'not_started' : proof ? 'settled' : 'unknown';
      const cost = totals();
      const attemptId = (input as ExecuteInput & { runtimeAttempt?: { attemptId:string } }).runtimeAttempt?.attemptId;
      const rejection = recordAcpBrokerRejection(this.db,{projectId:project.id,attemptId,nodeId:node.id,roleId:node.role!},beforeStop);
      const code = input.signal.aborted ? 'ACP_ABORTED' : duration.aborted ? 'ACP_TIME_LIMIT'
        : violation ?? (nativeRequestLimitReached(snapshot, effectiveMaxRequests) ? 'ACP_REQUEST_LIMIT' : undefined) ??
        acpRuntimeFailureCode(error, phase, rejection);
      const attempt:{outcome:'not_started'|'settled'|'unknown';usageProof?:AcpUsageProof}={outcome,...proof?{usageProof:proof}:{}};
      const failure = new RuntimeExecutionError(code, cost.costUsd,'gpt-6-luna',cost.inputTokens,cost.outputTokens,cost.cacheReadTokens,attempt);
      throw failure;
    } finally { if(abortListener)signal.removeEventListener('abort',abortListener);connection?.close(); }
  }
}
