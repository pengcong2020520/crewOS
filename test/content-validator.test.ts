import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contentValidationFailure } from '../packages/protocol/src/content-validator.js';

test('Mermaid validator requires a closed fenced block in draft and publication gates', () => {
  const check = (text: string) => contentValidationFailure('contains_mermaid_block', 'system_spec', text);
  assert.equal(check('```mermaid\nflowchart TD\nA-->B'), 'MERMAID_REQUIRED: system_spec');
  assert.equal(check('```ts\nconst fake = "```mermaid";\n```'), 'MERMAID_REQUIRED: system_spec');
  assert.equal(check('```mermaid\nflowchart TD\nA-->B\n```'), undefined);
  assert.equal(check('```ts\nconst x = 1;\n```\n```mermaid\nflowchart TD\nA-->B\n```'), undefined);
});
