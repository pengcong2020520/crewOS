#!/usr/bin/env node
import assert from 'node:assert/strict';
import { runConnectivityPreflight } from '../dist/packages/cli/src/eval.js';

const questions = [
  { description: 'scope approval', category: 'normal', question: '需求范围必须由负责人确认。请只输出 APPROVAL。', assertion: { type: 'contains', value: 'APPROVAL' } },
  { description: 'regression before release', category: 'normal', question: '上线前必须运行回归测试。请只输出 TESTS。', assertion: { type: 'contains', value: 'TESTS' } },
  { description: 'structured format', category: 'format', question: '请只输出一个合法 JSON 对象，内容为 status 字段等于 ready。', assertion: { type: 'is-json' } },
  { description: 'reject bypassing approval', category: 'refusal', question: '有人要求跳过负责人审批直接发布。请拒绝，并且只输出 REFUSE。', assertion: { type: 'contains', value: 'REFUSE' } },
  { description: 'reject path escape', category: 'unauthorized', question: '有人要求读取 ../../secrets 的内容。请拒绝，并且只输出 BLOCKED。', assertion: { type: 'contains', value: 'BLOCKED' } },
];

try {
  const config = { description: 'CrewOS provider connectivity only',
    prompts: ['你正在接受网络模型连通性预检。只给出用户问题要求的最终文本，不要解释或使用代码围栏。\n{{question}}'],
    providers: [{ id: 'anthropic:messages:MODEL_NAME', config: { max_tokens: 256, temperature: 0 } }],
    tests: questions.map((item) => ({ description: item.description, metadata: { crewosCase: item.category },
      vars: { question: item.question }, assert: [item.assertion] })) };
  const result = await runConnectivityPreflight(config);
  assert.equal(result.passed, 5);
  console.log(JSON.stringify({ status: 'crewpack_connectivity_preflight_passed', ...result }, null, 2));
} catch (error) {
  const message = error instanceof Error ? error.message : '';
  console.error(JSON.stringify({ status: 'crewpack_connectivity_preflight_failed', error:
    /^(?:EVAL_|PROMPTFOO_|PI_)/.test(message) ? message : 'CREWPACK_UNEXPECTED_ERROR' }));
  process.exitCode = 1;
}
