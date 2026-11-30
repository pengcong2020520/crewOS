import type { Client } from '@larksuiteoapi/node-sdk';
import type { Readable } from 'node:stream';
import { IntakeError } from './types.js';

type MessageResourceClient = Pick<Client['im']['messageResource'], 'get'>;
const MAX_RESOURCE_BYTES = 20 * 1024 * 1024;

export async function downloadFeishuMessageResource(
  client: MessageResourceClient,
  input: { messageId: string; fileKey: string; type: 'image' | 'file'; signal?: AbortSignal },
): Promise<Buffer> {
  if (!input.messageId || !input.fileKey || !['image', 'file'].includes(input.type)) {
    throw new IntakeError('INTAKE_INVALID_RESOURCE');
  }
  if (input.signal?.aborted) throw new IntakeError('INTAKE_CANCELLED');
  let stream: Readable | undefined;
  let rejectPending: ((error: Error) => void) | undefined;
  const aborted = new Promise<never>((_, reject: (error: Error) => void) => { rejectPending = reject; });
  const onAbort = () => {
    const error = new IntakeError('INTAKE_CANCELLED');
    stream?.destroy(error);
    rejectPending?.(error);
  };
  input.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    // This SDK method binds the file key to the message ID. Arbitrary body URLs
    // are never fetched as attachments.
    const response = await Promise.race([client.get({ params: { type: input.type },
      path: { message_id: input.messageId, file_key: input.fileKey } }), aborted]);
    if (input.signal?.aborted) throw new IntakeError('INTAKE_CANCELLED');
    stream = response.getReadableStream();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      if (input.signal?.aborted) throw new IntakeError('INTAKE_CANCELLED');
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_RESOURCE_BYTES) throw new IntakeError('INTAKE_SIZE_LIMIT');
      chunks.push(bytes);
    }
    if (!size) throw new IntakeError('INTAKE_RESOURCE_EMPTY');
    return Buffer.concat(chunks);
  } catch (error) {
    stream?.destroy();
    if (error instanceof IntakeError) throw error;
    throw new IntakeError('INTAKE_DOWNLOAD_FAILED');
  } finally {
    input.signal?.removeEventListener('abort', onAbort);
  }
}
