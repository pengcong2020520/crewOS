import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RoleExecutor, ExecutionResult } from '../engine/workflow.js';
import type { CrewDb } from '../store/db.js';
import { assertSafePath, roleAllowsArtifact } from '../../../../packages/core-guard/src/access.js';
import { validateClarifyQuestions } from '../../../../packages/protocol/src/questions.js';
import { loadRoleProfile, roleTaskPrompt } from './role-profile.js';

interface ToolBlock { type: 'tool_use'; id: string; name: string; input: unknown }
interface ModelBody {
  content?: Array<ToolBlock | { type: string; [key: string]: unknown }>;
  stop_reason?: string;
  model?: string;
  usage?: { input_tokens?: number; output_tokens?: number; cost?: number; opencode?: { list_cost?: number } };
}
type Message = { role: 'user' | 'assistant'; content: string | Array<Record<string, unknown>> };

export class ToolExecutionError extends Error {
  constructor(message: string, readonly incurredCostUsd: number, readonly inputTokens: number, readonly outputTokens: number) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export class ModelToolExecutor implements RoleExecutor {
  constructor(readonly db: CrewDb, readonly options: {
    baseUrl: string; apiKey: string; model: string; fetchImpl?: typeof fetch;
  }) {}

  async execute(input: Parameters<RoleExecutor['execute']>[0]): Promise<ExecutionResult> {
    const { project, node, workspace, pack } = input;
    if (!node.role || !node.outputs?.length || !node.skills?.length) throw new Error(`REAL_TOOL_NODE_UNSUPPORTED: ${node.id}`);
    const profile = await loadRoleProfile(pack, node.role);
    const outputs = node.outputs.map((id) => {
      const artifact = pack.manifest.artifacts.find((item) => item.id === id);
      if (!artifact || !roleAllowsArtifact(profile.role.writeDirs, artifact.path)) throw new Error(`ROLE_WRITE_DENIED: ${node.role}:${id}`);
      return artifact;
    });
    const upstream = await Promise.all((node.dependsOnArtifacts ?? []).map(async (id) => {
      const artifact = pack.manifest.artifacts.find((item) => item.id === id);
      if (!artifact || !roleAllowsArtifact(profile.role.readDirs, artifact.path)) throw new Error(`ROLE_READ_DENIED: ${node.role}:${id}`);
      const file = await assertSafePath(workspace.artifactsDir, artifact.path);
      return `## 上游产物 ${id} (${artifact.path})\n${await readFile(file, 'utf8')}`;
    }));
    const conversation = this.db.projectConversation(project.id).filter((turn) => turn.role === 'user').map((turn) => turn.content).join('\n');
    const gateRow = this.db.raw.prepare("SELECT payload_json FROM project_events WHERE project_id=? AND kind='gate_decision' AND json_extract(payload_json,'$.decision')='approve' ORDER BY seq DESC LIMIT 1")
      .get(project.id) as { payload_json: string } | undefined;
    const approvedAnswers = gateRow ? (JSON.parse(gateRow.payload_json) as { answers?: Record<string, string> }).answers : undefined;
    const request = [
      `项目需求：${project.demand_raw}`,
      conversation && `当前群聊补充：\n${conversation}`,
      ...upstream,
      approvedAnswers && `负责人在飞书关口确认的选项：${JSON.stringify(approvedAnswers)}。必须遵守这些选择，不得采用其他默认项。`,
      `本节点只能提交以下产物：${outputs.map((item) => `${item.id} → ${item.path}`).join('；')}。`,
      node.id === 'clarify_scope' ? 'clarify_questions 请调用 submit_questions 工具提交结构化题目；无需澄清时提交空数组。每题的 options 是带 key(A/B/C/D) 和 label 的对象数组，default_option 必须是其中一个 key。' : '',
      node.id === 'design_contract' ? 'system_spec 必须有可执行的 z.object(...) 或 JSON Schema 对象契约、闭合的 ```mermaid 代码块，以及至少五条 Given/When/Then 验收用例；明确处理负责人已确认的全部选项。' : '',
      '请按实际需求写出具体内容；没有读到的附件或外部系统不要声称已核实。',
    ].filter(Boolean).join('\n\n');
    const system = roleTaskPrompt(profile, node.id);
    const messages: Message[] = [{ role: 'user', content: request }];
    let costUsd = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let modelUsed = this.options.model;
    const sessionId = `crewos-${randomUUID()}`;
    const callModel = async (tool: 'load_skill' | 'write_artifact' | 'submit_questions', schema: Record<string, unknown>): Promise<ToolBlock> => {
      const response = await (this.options.fetchImpl ?? fetch)(`${this.options.baseUrl.replace(/\/+$/, '')}/v1/messages`, {
        method: 'POST', signal: AbortSignal.timeout(tool === 'load_skill' ? 90000 : 180000),
        headers: {
          'content-type': 'application/json', 'anthropic-version': '2023-06-01',
          authorization: `Bearer ${this.options.apiKey}`, 'x-api-key': this.options.apiKey,
          ...(/^https:\/\/opencode\.ai\/(?:inference|zen)\/go(?:\/|$)/.test(this.options.baseUrl)
            ? { 'user-agent': 'crewos/0.1', 'x-opencode-session': sessionId } : {}),
        },
        body: JSON.stringify({ model: this.options.model, max_tokens: tool === 'load_skill' ? 1200 : 16000,
          system, messages, tools: [{ name: tool, description: tool === 'load_skill' ? '读取当前节点声明的技能原文' : tool === 'submit_questions' ? '提交有明确选项键和推荐键的澄清题' : '把当前节点声明的产物写入隔离工作区', input_schema: schema }],
          tool_choice: { type: 'tool', name: tool } }),
      });
      if (!response.ok) throw new ToolExecutionError(`MODEL_HTTP_${response.status}`, costUsd, inputTokens, outputTokens);
      const body = await response.json() as ModelBody;
      inputTokens += body.usage?.input_tokens ?? 0;
      outputTokens += body.usage?.output_tokens ?? 0;
      modelUsed = body.model ?? modelUsed;
      const price = body.usage?.opencode?.list_cost ?? body.usage?.cost;
      if (price === undefined || !Number.isFinite(price) || price < 0) throw new ToolExecutionError('MODEL_COST_UNKNOWN', costUsd, inputTokens, outputTokens);
      costUsd += price;
      const blocks = (body.content ?? []).filter((item): item is ToolBlock => item.type === 'tool_use');
      if (body.stop_reason !== 'tool_use' || blocks.length !== 1 || blocks[0]?.name !== tool || !blocks[0].id) {
        throw new ToolExecutionError(`MODEL_TOOL_REQUIRED: ${tool}:${body.stop_reason ?? 'unknown'}`, costUsd, inputTokens, outputTokens);
      }
      return blocks[0];
    };

    for (const skillId of node.skills) {
      const call = await callModel('load_skill', {
        type: 'object', additionalProperties: false,
        properties: { skill: { type: 'string', enum: [skillId] } }, required: ['skill'],
      });
      if (!isRecord(call.input) || call.input.skill !== skillId) throw new ToolExecutionError('SKILL_NOT_DECLARED', costUsd, inputTokens, outputTokens);
      const skill = profile.skills.find((item) => item.id === skillId);
      if (!skill) throw new ToolExecutionError('SKILL_NOT_FOUND', costUsd, inputTokens, outputTokens);
      this.db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, roleId: node.role, tool: 'load_skill', skillId, status: 'succeeded' });
      messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: call.name, input: call.input }] });
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: skill.content }] });
    }

    const artifacts: Record<string, string> = {};
    const toolDir = path.join(workspace.scratchDir, '.agent-tools', node.id);
    await rm(toolDir, { recursive: true, force: true });
    await mkdir(toolDir, { recursive: true });
    for (const artifact of outputs) {
      const questionsArtifact = artifact.id === 'clarify_questions';
      const write = questionsArtifact ? await callModel('submit_questions', {
        type: 'object', additionalProperties: false,
        properties: { questions: { type: 'array', maxItems: 3, items: {
          type: 'object', additionalProperties: false,
          properties: {
            id: { type: 'string' }, question: { type: 'string' }, reason: { type: 'string' },
            options: { type: 'array', minItems: 2, maxItems: 4, items: { type: 'object', additionalProperties: false,
              properties: { key: { type: 'string', enum: ['A', 'B', 'C', 'D'] }, label: { type: 'string' } }, required: ['key', 'label'] } },
            default_option: { type: 'string', enum: ['A', 'B', 'C', 'D'] },
          }, required: ['id', 'question', 'reason', 'options', 'default_option'],
        } } }, required: ['questions'],
      }) : await callModel('write_artifact', {
        type: 'object', additionalProperties: false,
        properties: { artifact_id: { type: 'string', enum: [artifact.id] }, content: { type: 'string', minLength: 1, maxLength: 60000 } },
        required: ['artifact_id', 'content'],
      });
      let content: unknown;
      try {
        content = questionsArtifact
          ? JSON.stringify(validateClarifyQuestions(isRecord(write.input) ? write.input.questions : undefined), null, 2)
          : isRecord(write.input) && write.input.artifact_id === artifact.id ? write.input.content : undefined;
      } catch (error) {
        this.db.emitEvent(project.id, 'agent_tool_rejected', { nodeId: node.id, tool: write.name, artifactId: artifact.id, error: String(error) });
        throw new ToolExecutionError(`ARTIFACT_CONTENT_INVALID: ${artifact.id}:${String(error)}`, costUsd, inputTokens, outputTokens);
      }
      if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content, 'utf8') > 60000) {
        const keys = isRecord(write.input) ? Object.keys(write.input).sort() : [];
        this.db.emitEvent(project.id, 'agent_tool_rejected', { nodeId: node.id, tool: write.name, artifactId: artifact.id, receivedKeys: keys });
        throw new ToolExecutionError(`ARTIFACT_CONTENT_INVALID: ${artifact.id}`, costUsd, inputTokens, outputTokens);
      }
      const file = await assertSafePath(toolDir, artifact.path);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content, { encoding: 'utf8', flag: 'wx' });
      artifacts[artifact.id] = content;
      this.db.emitEvent(project.id, 'agent_tool_call', { nodeId: node.id, roleId: node.role, tool: write.name, artifactId: artifact.id,
        path: artifact.path, sha256: createHash('sha256').update(content).digest('hex'), bytes: Buffer.byteLength(content, 'utf8'), status: 'succeeded' });
      messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: write.id, name: write.name, input: write.input }] });
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: write.id, content: `${artifact.id} 已写入本节点隔离草稿；继续提交剩余声明产物。` }] });
    }
    this.db.emitEvent(project.id, 'agent_execution', { nodeId: node.id, roleId: node.role, model: modelUsed, inputTokens, outputTokens, costUsd });
    return { artifacts, costUsd, modelUsed };
  }
}
