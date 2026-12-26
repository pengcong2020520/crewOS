import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { projectFailureSummary, workflowProgressText } from '../apps/server/src/gateway/lark-channel.js';
import { loadCrewPack } from '../packages/protocol/src/crew.js';

test('progress text follows the pinned workflow and only reports role handoffs', async () => {
  const id = 'project-one';
  const pack = await loadCrewPack(path.resolve('crews/mvp-fullstack-crew'));
  assert.match((await workflowProgressText(id, 'step_completed', { nodeId: 'design_contract', next: 'implement_app' }, pack))!, /架构师.*研发/);
  assert.match((await workflowProgressText(id, 'step_completed', { nodeId: 'implement_app', next: 'independent_audit' }, pack))!, /研发.*审计/);
  assert.match((await workflowProgressText(id, 'audit_blocked', { nodeId: 'independent_audit', retryNode: 'implement_app', attempt: 2 }, pack))!, /审计.*研发.*第 2 次/);
  assert.equal(await workflowProgressText(id, 'step_completed', { nodeId: 'independent_audit', next: 'implement_app' }, pack), undefined);
  assert.match((await workflowProgressText(id, 'step_completed', { nodeId: 'independent_audit', next: 'compose_delivery_doc' }, pack))!, /审计.*文档/);
  assert.equal(await workflowProgressText(id, 'step_completed', { nodeId: 'compose_delivery_doc', next: 'gate_release_accept' }, pack), undefined);
  assert.equal(await workflowProgressText(id, 'agent_tool_call', { nodeId: 'implement_app', next: 'independent_audit' }, pack), undefined);

  const renamed = { ...pack, workflow: { ...pack.workflow, nodes: pack.workflow.nodes.map((node) => ({ ...node,
    id: node.id === 'design_contract' ? 'plan_scope' : node.id === 'implement_app' ? 'build_slice' : node.id,
    next: node.next === 'implement_app' ? 'build_slice' : node.next,
  })) } };
  assert.match((await workflowProgressText(id, 'step_completed', { nodeId: 'plan_scope', next: 'build_slice' }, renamed))!, /架构师.*研发/);
});

test('failure replies stay concise while preserving the actionable error', () => {
  const privateDetail = 'Error: PI_TOOL_REJECTION_LIMIT: Error: ENOENT open /Users/owner/crewOS/workspace/35eddc6d-f4dc-46cd-96a3-cbfeaaf56763/roles/coordinator/scratch/wiki/WIKI.md'; // privacy-check: allow home-path synthetic fixture
  const message = projectFailureSummary(privateDetail);
  assert.equal(message, 'PI_TOOL_REJECTION_LIMIT: 角色已达工具调用上限');
  assert.doesNotMatch(message, /Users|crewOS|35eddc6d|WIKI\.md|ENOENT/);
  assert.match(projectFailureSummary('Error: SANDBOX_TEST_FAILED: /private/test-output'), /^SANDBOX_TEST_FAILED: 自动验证未通过$/);
  assert.match(projectFailureSummary('Error: /secret/MODEL_API_KEY.txt'), /^WORKFLOW_FAILED:/);
});
