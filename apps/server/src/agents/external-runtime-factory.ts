import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { RoleExecutor } from '../engine/workflow.js';
import type { CrewDb } from '../store/db.js';
import { DurableRuntimeExecutor } from './durable-runtime-executor.js';
import { NATIVE_MAX_REQUESTS } from './model-response-broker.js';
import { AcpCodexExecutor, ACP_LUNA_CODE_MODE_TOOL_HASHES } from './acp-codex-executor.js';
import { ACP_NODE_IMAGE } from './acp-linux-launcher.js';
import { buildExternalRoleContext } from './external-role-context.js';
import { createExternalRoleWiki } from './external-role-wiki.js';
import { PiAgentExecutor } from './pi-agent-executor.js';
import { PiGatewayClient, piGatewayConfigFromEnv } from './pi-gateway-client.js';
import type { NodeSandbox } from '../sandbox/docker-node.js';
import { assertRuntimePackage, externalRuntimePath, externalRuntimeSelection,
  preflightExternalDocker } from './external-runtime-environment.js';

/** No supplier call or native agent session is opened while constructing inventory. */
export async function createExternalRuntimeAdapters(db: CrewDb, options: {repoRoot: string; env?: NodeJS.ProcessEnv;
  sandbox?: NodeSandbox}): Promise<{
  executors: Readonly<Record<string, RoleExecutor>>; availableRuntimeIds: ReadonlySet<string>; piGatewayReady: boolean;
}> {
  const env = options.env ?? process.env;
  const enabled = externalRuntimeSelection(env);
  const executors: Record<string, RoleExecutor> = {};
  if (!enabled.size) return {executors,availableRuntimeIds:new Set(),piGatewayReady:false};
  let piGatewayReady = false;
  if (enabled.has('pi')) {
    const gateway = piGatewayConfigFromEnv(env);
    await new PiGatewayClient(gateway).preflight();
    executors.pi = new DurableRuntimeExecutor(db, 'pi', new PiAgentExecutor(db,
      { providerId: 'opencode-go', modelId: 'gpt-6-luna', gateway, sandbox: options.sandbox }));
    piGatewayReady = true;
  }
  if (enabled.has('acp:codex')) {
    if (process.platform !== 'linux') throw new Error('EXTERNAL_RUNTIME_LINUX_REQUIRED');
    if (process.version !== 'v24.22.3') throw new Error('EXTERNAL_PARENT_NODE_VERSION_UNVERIFIED');
    const repoRoot = await realpath(options.repoRoot);
    await preflightExternalDocker([ACP_NODE_IMAGE]);
    const wikiContext = createExternalRoleWiki(db);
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
  return {executors,availableRuntimeIds:new Set(Object.keys(executors)),piGatewayReady};
}
