import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectFailureSummary, workflowProgressText } from '../apps/server/src/gateway/lark-channel.js';

test('progress text only reports validated stage completions and audit repair', () => {
  const id = 'project-one';
  assert.match(workflowProgressText(id, 'step_completed', { nodeId: 'design_contract' })!, /架构师契约已发布/);
  assert.match(workflowProgressText(id, 'step_completed', { nodeId: 'implement_app' })!, /已通过无网沙箱/);
  assert.match(workflowProgressText(id, 'audit_blocked', { attempt: 2 })!, /第 2 次/);
  assert.equal(workflowProgressText(id, 'step_completed', { nodeId: 'independent_audit', next: 'implement_app' }), undefined);
  assert.match(workflowProgressText(id, 'step_completed', { nodeId: 'independent_audit', next: 'compose_delivery_doc' })!, /独立审计通过/);
  assert.equal(workflowProgressText(id, 'step_completed', { nodeId: 'compose_delivery_doc' }), undefined);
  assert.equal(workflowProgressText(id, 'agent_tool_call', { nodeId: 'implement_app' }), undefined);
});

test('failure replies stay concise while preserving the actionable error', () => {
  const message = projectFailureSummary(`Error: SANDBOX_TEST_FAILED: ${'case failed '.repeat(100)}`);
  assert.ok(message.length <= 241);
  assert.match(message, /^SANDBOX_TEST_FAILED:/);
});
