import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from '../../../../packages/core-guard/src/access.js';
import type { RoleExecutor } from '../engine/workflow.js';
import type { CrewDb } from '../store/db.js';
import { DurableRuntimeExecutor } from './durable-runtime-executor.js';
import { ManagedOpenClawGatewayExecutor } from './openclaw-managed-gateway.js';
import { NATIVE_MAX_REQUESTS, startModelResponseBroker } from './model-response-broker.js';
import { AcpCodexExecutor, ACP_LUNA_CODE_MODE_TOOL_HASHES } from './acp-codex-executor.js';
import { ACP_NODE_IMAGE } from './acp-linux-launcher.js';
import { buildExternalRoleContext } from './external-role-context.js';
import { createExternalRoleWiki } from './external-role-wiki.js';
import { assertOpenClawNode, assertRuntimeDependency, assertRuntimePackage, externalRuntimePath, externalRuntimeSelection,
  OPENCLAW_SANDBOX_IMAGE, OPENCLAW_VERSION, preflightExternalDocker } from './external-runtime-environment.js';

/** No supplier call or native agent session is opened while constructing inventory. */
export async function createExternalRuntimeAdapters(db: CrewDb, options: {repoRoot: string; env?: NodeJS.ProcessEnv}): Promise<{
  executors: Readonly<Record<string, RoleExecutor>>; availableRuntimeIds: ReadonlySet<string>;
}> {
  const env = options.env ?? process.env;
  const enabled = externalRuntimeSelection(env);
  const executors: Record<string, RoleExecutor> = {};
  if (!enabled.size) return {executors,availableRuntimeIds:new Set()};
  if (process.platform !== 'linux') throw new Error('EXTERNAL_RUNTIME_LINUX_REQUIRED');
  if (process.version !== 'v24.22.3') throw new Error('EXTERNAL_PARENT_NODE_VERSION_UNVERIFIED');
  const repoRoot = await realpath(options.repoRoot);
  const dockerHost = await preflightExternalDocker([
    ...(enabled.has('openclaw') ? [OPENCLAW_SANDBOX_IMAGE] : []),
    ...(enabled.has('acp:codex') ? [ACP_NODE_IMAGE] : []),
  ]);
  const wikiContext = createExternalRoleWiki(db);
  if (enabled.has('openclaw')) {
    const root = await externalRuntimePath(env.CREWOS_OPENCLAW_RUNTIME_DIR, 'directory');
    const modules = await externalRuntimePath(path.join(root,'node_modules'), 'directory');
    await assertRuntimePackage(modules, 'openclaw', OPENCLAW_VERSION);
    await assertRuntimeDependency(modules, 'openclaw', 'ws', '8.23.1');
    await assertRuntimePackage(path.join(repoRoot,'node_modules'), '@openclaw/gateway-client', OPENCLAW_VERSION);
    await assertRuntimePackage(path.join(repoRoot,'node_modules'), '@openclaw/gateway-protocol', OPENCLAW_VERSION);
    await assertRuntimeDependency(path.join(repoRoot,'node_modules'),'@openclaw/gateway-client','ws','8.23.1');
    const entry = await externalRuntimePath(path.join(modules,'openclaw','openclaw.mjs'), 'file');
    const node = await externalRuntimePath(env.CREWOS_OPENCLAW_NODE_BIN, 'file');
    await assertOpenClawNode(node);
    const privateRoot = await assertSafePath(repoRoot, 'data/external-runtimes/openclaw');
    await mkdir(privateRoot,{recursive:true,mode:0o700});
    const info = await lstat(privateRoot);
    if (info.mode & 0o077 || info.uid !== process.getuid?.() || await realpath(privateRoot) !== privateRoot) {
      throw new Error('GATEWAY_MANAGED_ROOT_UNSAFE');
    }
    const inner = new ManagedOpenClawGatewayExecutor(db, { privateRoot,apiKey:env.MODEL_API_KEY!,nodePath:node,
      openclawEntry:entry,dockerHost,sandboxImage:OPENCLAW_SANDBOX_IMAGE,
      limits:{maxRequests:NATIVE_MAX_REQUESTS,budgetUsd:.3,maxRequestBytes:256*1024,maxOutputTokens:4096},wikiContext,
      startBroker: async brokerOptions => startModelResponseBroker({...brokerOptions,
        recordReceipt:receipt => brokerOptions.recordReceipt({...receipt,
          usageComplete:receipt.usageComplete === true ? true : undefined})}) });
    executors.openclaw = new DurableRuntimeExecutor(db,'openclaw',inner);
  }
  if (enabled.has('acp:codex')) {
    const root = await externalRuntimePath(env.CREWOS_ACP_RUNTIME_DIR, 'directory');
    const modules = await externalRuntimePath(path.join(root,'node_modules'),'directory');
    for (const [name,version] of [['@agentclientprotocol/sdk','2.12.0'],['@agentclientprotocol/codex-acp','2.12.1'],['@openai/codex','0.172.0']]) {
      await assertRuntimePackage(modules,name!,version!);
    }
    const bridge = await externalRuntimePath(path.join(repoRoot,'scripts','acp-uds-bridge.mjs'),'file');
    const inner = new AcpCodexExecutor(db,{apiKey:env.MODEL_API_KEY!,nodeModulesPath:modules,bridgeScript:bridge,
      policy:{mode:'native-tools',protocol:'codex-responses-lite',toolDefinitionHashes:ACP_LUNA_CODE_MODE_TOOL_HASHES},
      maxRequests:NATIVE_MAX_REQUESTS,maxRequestBytes:256*1024,maxOutputTokens:4096,
      contextBuilder: input => buildExternalRoleContext(db,input,{wikiContext,
        outputPathForArtifact:artifact => `/work/outputs/${artifact.path}`,
        runtimeInstructions:'使用当前实际编码工具读取 /work/inputs 与 /work/skills，在 /work/outputs 写声明产物，/work/scratch 只作本项目草稿。只能通过实际编码工具运行本节点声明的测试；不得虚构测试回执。容器没有外网，输入与技能目录只读；不能扩大权限、调用宿主工具或绕过关口。'}) });
    executors['acp:codex'] = new DurableRuntimeExecutor(db,'acp:codex',inner);
  }
  return {executors,availableRuntimeIds:new Set(Object.keys(executors))};
}
