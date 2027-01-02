/** Reduce old successful terminal transcripts only. Never change call arguments,
 * messages, failed commands, reasoning or the newest command/result exchange.
 * The object belongs to the relay and has already passed the tool/input guards. */
export function encodeCodexRequest(body: Record<string, unknown>, limit: number): string {
  const serialized = JSON.stringify(body);
  let bytes = Buffer.byteLength(serialized);
  if (bytes <= limit || !Array.isArray(body.input)) return serialized;

  const input: unknown[] = body.input;
  const calls = new Map<string, number>();
  const seen = new Set<string>();
  let newest = -1;
  for (const [i, item] of input.entries()) {
    if (!record(item)) continue;
    if (item.type === 'function_call' || item.type === 'custom_tool_call') newest = i;
    if (typeof item.call_id !== 'string' || !item.call_id) continue;
    if (item.type === 'function_call' && item.name === 'exec_command' && !seen.has(item.call_id)) {
      calls.set(item.call_id, i);
    }
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      if (seen.has(item.call_id)) calls.delete(item.call_id);
      seen.add(item.call_id);
    }
  }

  for (const [i, item] of input.entries()) {
    if (i >= newest || bytes <= limit) break;
    if (!record(item) || item.type !== 'function_call_output' || typeof item.call_id !== 'string') continue;
    const call = calls.get(item.call_id);
    const text = item.output;
    if (call === undefined || call >= i || typeof text !== 'string' || text.length <= 2048) continue;
    // Match the envelope, never a success string printed by a failed command.
    const header = text.split('\nOutput:\n', 1)[0]!;
    if (header.length > 512 || header.length === text.length
      || !/^(?:Chunk ID: [\da-f]+\n)?(?:Wall time: [\d.]+ seconds\n)?Process exited with code 0(?:\nOriginal token count: \d+)?$/.test(header)) continue;
    const chars = Array.from(text);
    const excerpt = chars.slice(0, 1024).join('') + '\n[CrewOS: earlier stdout shortened; '
      + Buffer.byteLength(text) + ' bytes originally. Re-read required file ranges before editing.]\n'
      + chars.slice(-768).join('');
    const saved = Buffer.byteLength(JSON.stringify(text)) - Buffer.byteLength(JSON.stringify(excerpt));
    if (saved <= 0) continue;
    item.output = excerpt;
    bytes -= saved;
  }
  // The caller enforces the final UTF-8 byte limit before any durable billing intent.
  return JSON.stringify(body);
}

function record(item: unknown): item is Record<string, unknown> {
  return item !== null && typeof item === 'object' && !Array.isArray(item);
}
