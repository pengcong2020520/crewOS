// Trusted container entrypoint. Never receives a supplier key or a host socket.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';

if (process.env.CREWOS_ACP_SOCKET !== '/run/crewos-broker.sock'
  || !/^[a-f0-9]{64}$/.test(process.env.CREWOS_ACP_CAPABILITY ?? '')
  || !['/opt/crewos/probe.mjs', '/opt/runtime/node_modules/@agentclientprotocol/codex-acp/dist/index.js'].includes(process.argv[2])) {
  throw new Error('ACP_BRIDGE_CONFIG_INVALID');
}
const outerProfile = process.env.CREWOS_ACP_PROFILE === 'verified-outer-container-code-mode';
if (!outerProfile && process.env.CREWOS_ACP_PROFILE !== 'workspace-write') throw new Error('ACP_BRIDGE_PROFILE_INVALID');
await mkdir('/home/agent/.codex', { recursive: true, mode: 0o700 });
await writeFile('/home/agent/.codex/config.toml', '[features]\nrespect_system_proxy = false\nsystem_proxy_fallback = false\n'
  + 'multi_agent = false\nmulti_agent_v2 = false\ndefault_mode_request_user_input = false\nrequest_permissions_tool = false\n'
  + '\n[features.code_mode_host]\nenabled = true\ndisable_in_process_fallback = true\n', { mode: 0o600 });
const sockets = new Set();
const server = net.createServer(client => {
  const upstream = net.createConnection('/run/crewos-broker.sock');
  sockets.add(client); sockets.add(upstream);
  client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy());
  client.on('close', () => { sockets.delete(client); upstream.destroy(); });
  upstream.on('close', () => { sockets.delete(upstream); client.destroy(); });
  client.pipe(upstream).pipe(client);
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(4013, '127.0.0.1', resolve); });
const env = { ...process.env, INITIAL_AGENT_MODE:outerProfile ? 'agent-full-access' : 'workspace-write',
  CODEX_CONFIG: JSON.stringify({ model: 'gpt-6-luna', model_reasoning_effort: 'low',
    sandbox_mode: outerProfile ? 'danger-full-access' : 'workspace-write', approval_policy: 'never',
    features: { respect_system_proxy: false, system_proxy_fallback: false,
      multi_agent:false,multi_agent_v2:false,default_mode_request_user_input:false,request_permissions_tool:false } }) };
const child = spawn(process.execPath, [process.argv[2]], { env, stdio: 'inherit' });
const close = () => { child.kill('SIGKILL'); for (const s of sockets) s.destroy(); server.close(); };
process.on('SIGTERM', close); process.on('SIGINT', close);
child.on('error', () => { process.exitCode = 1; close(); });
child.on('exit', (code) => { process.exitCode = code ?? 1; close(); });
