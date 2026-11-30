import { parseDocument } from './parsers.js';
import { IntakeError, type AttachmentKind } from './types.js';

const kind = process.argv[2] as AttachmentKind;
const chunks: Buffer[] = [];
let size = 0;
try {
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 20 * 1024 * 1024) throw new IntakeError('INTAKE_SIZE_LIMIT');
    chunks.push(bytes);
  }
  const parsed = await parseDocument(kind, Buffer.concat(chunks));
  process.stdout.write(JSON.stringify({ ok: true, parsed }));
} catch (error) {
  const code = error instanceof IntakeError ? error.code : 'INTAKE_PARSE_FAILED';
  process.stdout.write(JSON.stringify({ ok: false, code }));
  process.exitCode = 1;
}
