import type { LarkChannelOptions } from '@larksuiteoapi/node-sdk';

// SDK 1.77.0 batches by chatId and retains only the last message's root/id.
// Both bots need each command, demand and attachment to retain its identity.
export function larkTransportSettings(): Pick<LarkChannelOptions, 'safety' | 'wsConfig' | 'handshakeTimeoutMs'> {
  return {
    safety: { batch: { text: { delayMs: 0, maxMessages: 1 } } },
    handshakeTimeoutMs: 10_000,
    wsConfig: { pingTimeout: 20 },
  };
}
