import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { fromLarkMessage } from '../apps/server/src/gateway/lark-channel.js';

test('SDK normalization extracts union_id and never substitutes open_id for authorization', () => {
  const message = {
    chatId: 'chat', chatType: 'group', messageId: 'm', content: '需求', mentionedBot: true,
    senderId: 'open-1', raw: { sender: { sender_id: { open_id: 'open-1', union_id: 'union-1' } } },
  } as NormalizedMessage;
  assert.equal(fromLarkMessage(message, 'feishu')?.senderUnionId, 'union-1');
  assert.equal(fromLarkMessage({ ...message, raw: { sender: { sender_id: { open_id: 'open-1' } } } }, 'feishu'), undefined);
  assert.equal(fromLarkMessage({ ...message, raw: undefined }, 'feishu'), undefined);
});
