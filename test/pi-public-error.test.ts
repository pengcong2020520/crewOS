import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicFailureSummary } from '../apps/server/src/gateway/public-error.js';

test('Pi execution failures keep stable public codes without exposing internal detail', () => {
  const expected: Record<string, string> = {
    PI_ROUND_LIMIT: '角色已达执行轮数上限',
    PI_TOOL_CALL_LIMIT: '角色已达工具调用上限',
    PI_TOOL_REJECTION_LIMIT: '角色已达工具调用上限',
    PI_TIME_LIMIT: '角色执行超时',
    PI_TEST_TIMEOUT: '角色执行超时',
    PI_COST_UNKNOWN: '模型费用尚无法确认',
    PI_ABORTED: '角色执行已取消',
    PI_MODEL_FAILED: '角色执行未完成',
    PI_RUNTIME_FAILED: '角色执行未完成',
    PI_TOOL_ID_INVALID: '角色执行未完成',
  };
  for (const [code, hint] of Object.entries(expected)) {
    assert.equal(publicFailureSummary(new Error(`${code}: private supplier details`)), `${code}: ${hint}`);
  }
  assert.equal(publicFailureSummary('PI_UNLISTED_INTERNAL: private supplier details'),
    'WORKFLOW_FAILED: 处理未完成');
  assert.equal(publicFailureSummary('MODEL_GATEWAY_RECEIPT_UNKNOWN: internal'),
    'MODEL_GATEWAY_RECEIPT_UNKNOWN: 模型调用未完成');
  assert.equal(publicFailureSummary('MODEL_GATEWAY_HTTP_502: internal'),
    'MODEL_GATEWAY_HTTP_502: 模型调用未完成');
  for (const retired of ['AGENT_ROUND_LIMIT', 'AGENT_TOOL_CALL_LIMIT', 'AGENT_DRAFT_VALIDATION_LIMIT',
    'MODEL_TOOL_REQUIRED', 'MODEL_STOP_UNSUPPORTED', 'MODEL_REQUEST_FAILED', 'MODEL_COST_UNKNOWN']) {
    assert.equal(publicFailureSummary(`${retired}: internal`), 'WORKFLOW_FAILED: 处理未完成');
  }
});
