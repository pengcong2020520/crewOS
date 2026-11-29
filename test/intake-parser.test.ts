import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { zipSync } from 'fflate';
import { CrewDb } from '../apps/server/src/store/db.js';
import { IntakeParser } from '../apps/server/src/gateway/intake/intake-parser.js';
import type { ParsedAttachment } from '../apps/server/src/gateway/intake/types.js';
import { IntakeError } from '../apps/server/src/gateway/intake/types.js';
import { downloadFeishuMessageResource } from '../apps/server/src/gateway/intake/feishu-resource.js';
import { parseIsolated } from '../apps/server/src/gateway/intake/isolated-parser.js';

const contentTypes = `<?xml version="1.0" encoding="UTF-8"?>
  <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/></Types>`;
function zip(parts: Record<string, string>): Buffer {
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(parts).map(([name, value]) => [name, Buffer.from(value)]))));
}
function docx(): Buffer {
  return zip({
    '[Content_Types].xml': contentTypes,
    '_rels/.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Scope</w:t></w:r></w:p>
      <w:p><w:r><w:t>Only testing</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Owner</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Team</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>Alice</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Product</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
      </w:body></w:document>`,
  });
}
function xlsx(extra: Record<string, string> = {}): Buffer {
  return zip({
    '[Content_Types].xml': contentTypes,
    'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/sharedStrings.xml': `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <si><t>Item</t></si><si><t>Amount</t></si><si><t>Cloud</t></si></sst>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><f>2*3</f><v>6</v></c></row>
      </sheetData></worksheet>`,
    ...extra,
  });
}
function pdf(): Buffer {
  const stream1 = 'BT /F1 12 Tf 72 720 Td (First page) Tj ET';
  const stream2 = 'BT /F1 12 Tf 72 720 Td (Second page) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream1.length} >>\nstream\n${stream1}\nendstream`,
    `<< /Length ${stream2.length} >>\nstream\n${stream2}\nendstream`,
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(body)); body += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body);
}
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64');

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-intake-'));
  const db = new CrewDb(path.join(root, 'data/crewos.sqlite'));
  const create = (rootId: string) => db.createProject({
    title: rootId, demand: 'Test attachment', chatId: 'chat', rootId, ownerId: 'owner',
    packId: 'pack', packVersion: '1', packHash: 'hash', entryNodeId: 'start',
    budgetLimitUsd: 2, stepLimitUsd: .5,
  }).id;
  return { root, db, create, intake: new IntakeParser(db, { snapshotRoot: path.join(root, 'data/intake') }) };
}
function input(projectId: string, messageId: string, resourceKey: string, fileName: string, bytes: Buffer) {
  return { projectId, messageId, resourceKey, fileName, bytes };
}

test('real PDF pages, Word heading/table and Excel sheet/header/row survive isolated parsing', async () => {
  const { root, db, create, intake } = await setup();
  const projectId = create('docs');
  const one = await intake.ingest(input(projectId, 'pdf-msg', 'pdf-key', 'brief.pdf', pdf()));
  const two = await intake.ingest(input(projectId, 'word-msg', 'word-key', 'brief.docx', docx()));
  const three = await intake.ingest(input(projectId, 'sheet-msg', 'sheet-key', 'budget.xlsx', xlsx()));
  assert.deepEqual([one.status, two.status, three.status], ['ready', 'ready', 'ready']);
  assert.deepEqual(one.parsed?.blocks.filter((block) => block.kind === 'page').map((block) => block.locator.page), [1, 2]);
  assert.match(one.parsed!.markdown, /Second page/);
  assert.deepEqual(two.parsed?.blocks.find((block) => block.kind === 'heading')?.locator.headingPath, ['Scope']);
  assert.match(two.parsed?.blocks.find((block) => block.kind === 'table')?.text ?? '', /Alice.*Product/);
  assert.deepEqual(three.parsed?.blocks.find((block) => block.kind === 'row')?.locator,
    { sheet: 'Budget', row: 2, columns: ['A', 'B'] });
  assert.match(three.parsed!.markdown, /B\(Amount\)=6/);
  const row = db.raw.prepare('SELECT snapshot_path,locator_json FROM source_ledger WHERE source_id=?').get(three.sourceId) as
    { snapshot_path: string; locator_json: string };
  assert.ok(row.snapshot_path.startsWith(path.join(await realpath(root), 'data/intake', projectId)));
  assert.equal(createHash('sha256').update(await readFile(row.snapshot_path)).digest('hex'), three.fileSha256);
  assert.match(row.locator_json, /Budget/);
  assert.match(db.projectSourceContext(projectId), new RegExp(`\\[ref:${three.sourceId}\\]`));
  db.close();
});

test('intake rejects a symlinked snapshot root without writing outside the project store', async () => {
  const { root, db, create, intake } = await setup();
  const outside = await mkdtemp(path.join(tmpdir(), 'crewos-intake-outside-'));
  await symlink(outside, path.join(root, 'data/intake'));
  const result = await intake.ingest(input(create('symlink'), 'm-link', 'k-link', 'brief.pdf', pdf()));
  assert.equal(result.status, 'failed');
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM media_parse_cache').get()!.n, 0);
  assert.deepEqual(await readdir(outside), []);
  db.close();
});

test('versioned cache shares parse work but preserves separate project sources', async () => {
  const { root, db, create } = await setup();
  const a = create('a'), b = create('b');
  let calls = 0;
  const parse = async (): Promise<ParsedAttachment> => {
    calls++;
    return { kind: 'pdf', mimeType: 'application/pdf', markdown: 'page',
      blocks: [{ kind: 'page', locator: { page: 1 }, text: 'page' }], warnings: [] };
  };
  const intake = new IntakeParser(db, { snapshotRoot: path.join(root, 'data/intake'), parse });
  const first = await intake.ingest(input(a, 'm1', 'k1', 'brief.pdf', pdf()));
  const second = await intake.ingest(input(b, 'm2', 'k2', 'brief.pdf', pdf()));
  assert.equal(calls, 1);
  assert.equal(second.reusedCache, true);
  assert.notEqual(first.sourceId, second.sourceId);
  assert.equal(intake.getParsed(a, second.sourceId), undefined);
  const upgraded = new IntakeParser(db, { snapshotRoot: path.join(root, 'data/intake'), parserVersionSuffix: 'new', parse });
  const third = await upgraded.ingest(input(a, 'm3', 'k3', 'brief.pdf', pdf()));
  assert.equal(calls, 2);
  assert.notEqual(third.cacheKey, first.cacheKey);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM source_ledger').get()!.n, 3);
  db.close();
});

test('image requires authorized vision, and a bounded provider records its actual usage', async () => {
  const { root, db, create, intake } = await setup();
  const projectId = create('image');
  const unavailable = await intake.ingest(input(projectId, 'm1', 'k1', 'image.png', png));
  assert.equal(unavailable.status, 'needs_vision');
  assert.equal(unavailable.errorCode, 'INTAKE_VISION_FORBIDDEN');
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM media_parse_cache').get()!.n, 0);
  let calls = 0;
  const visual = new IntakeParser(db, { snapshotRoot: path.join(root, 'data/intake'), vision: {
    id: 'test-vision', version: '1', maxCostUsd: .01,
    describe: async () => { calls++; return { description: 'Blurry test image; no reliable text', model: 'test', costUsd: .005, uncertainty: 'BLURRY' }; },
  } });
  const ready = await visual.ingest({ ...input(projectId, 'm1', 'k1', 'image.png', png), visionAuthorized: true, visionBudgetUsd: .01 });
  assert.equal(ready.status, 'ready');
  assert.equal(calls, 1);
  assert.equal(db.getProject(projectId)?.spent_usd, .005);
  assert.throws(() => visual.getParsed(projectId, ready.sourceId), (error: unknown) => error instanceof IntakeError && error.code === 'INTAKE_VISION_FORBIDDEN');
  const deniedRetry = await visual.ingest(input(projectId, 'm1', 'k1', 'image.png', png));
  assert.equal(deniedRetry.status, 'needs_vision');
  assert.equal(deniedRetry.parsed, undefined);
  assert.match(visual.getParsed(projectId, ready.sourceId, true)?.markdown ?? '', /no reliable text/);
  assert.equal(db.projectSourceContext(projectId), '');
  assert.match(db.projectSourceContext(projectId, true), /Blurry test image/);
  db.close();
});

test('invalid, oversized, macro and external-link inputs fail without a success cache', async () => {
  const { db, create, intake } = await setup();
  const projectId = create('bad');
  const samples = [
    { name: 'spoof.pdf', bytes: docx(), code: 'INTAKE_MIME_MISMATCH' },
    { name: 'huge.pdf', bytes: Buffer.alloc(21 * 1024 * 1024), code: 'INTAKE_SIZE_LIMIT' },
    { name: 'macro.docx', bytes: zip({ '[Content_Types].xml': contentTypes, 'word/document.xml': '<x/>', 'word/vbaProject.bin': 'x' }), code: 'INTAKE_ACTIVE_CONTENT' },
    { name: 'link.xlsx', bytes: xlsx({ 'xl/externalLinks/externalLink1.xml': '<x/>' }), code: 'INTAKE_ACTIVE_CONTENT' },
    { name: 'entity.xlsx', bytes: xlsx({ 'xl/worksheets/sheet1.xml': '<!DOCTYPE x [<!ENTITY y SYSTEM "file:///etc/passwd">]><x/>' }), code: 'INTAKE_ACTIVE_CONTENT' },
    { name: 'bomb.docx', bytes: zip({ '[Content_Types].xml': contentTypes, 'word/document.xml': '<x/>', 'word/giant.xml': 'a'.repeat(1_000_000) }), code: 'INTAKE_ZIP_LIMIT' },
    { name: 'broken.pdf', bytes: Buffer.from('%PDF-not a real PDF'), code: 'INTAKE_CORRUPT_PDF' },
  ];
  for (const [index, sample] of samples.entries()) {
    const result = await intake.ingest(input(projectId, `msg-${index}`, `key-${index}`, sample.name, sample.bytes));
    assert.equal(result.status, 'failed', sample.name);
    assert.equal(result.errorCode, sample.code, sample.name);
  }
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM media_parse_cache').get()!.n, 0);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM source_ledger WHERE status='failed'").get()!.n, samples.length);
  db.close();
});

test('abort leaves a cancelled source without a cached result', async () => {
  const { root, db, create } = await setup();
  const controller = new AbortController();
  const intake = new IntakeParser(db, { snapshotRoot: path.join(root, 'data/intake'), parse: async () => {
    controller.abort();
    return { kind: 'pdf', mimeType: 'application/pdf', markdown: 'late',
      blocks: [{ kind: 'page', locator: { page: 1 }, text: 'late' }], warnings: [] };
  } });
  const result = await intake.ingest({ ...input(create('stop'), 'm', 'k', 'brief.pdf', pdf()), signal: controller.signal });
  assert.equal(result.status, 'cancelled');
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM media_parse_cache').get()!.n, 0);
  db.close();
});

test('legacy SHA cache stays on disk but is never reused as versioned parse data', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crewos-intake-migrate-'));
  const file = path.join(root, 'old.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE media_parse_cache
    (file_sha256 TEXT PRIMARY KEY,mime_type TEXT NOT NULL,parsed_markdown TEXT NOT NULL,last_hit_at TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE source_ledger
    (source_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,kind TEXT NOT NULL,locator TEXT NOT NULL,
     content_sha256 TEXT NOT NULL,snapshot_path TEXT NOT NULL,fetched_at TEXT NOT NULL);
    INSERT INTO media_parse_cache VALUES ('old-hash','application/pdf','old text','2026','2026');`);
  old.close();
  const db = new CrewDb(file);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM media_parse_cache_legacy').get()!.n, 1);
  assert.equal(db.raw.prepare('SELECT count(*) AS n FROM media_parse_cache').get()!.n, 0);
  assert.ok((db.raw.prepare('PRAGMA table_info(source_ledger)').all() as Array<{ name: string }>).some((column) => column.name === 'resource_key'));
  db.close();
});

test('official message resource loader binds message and file key and caps streamed bytes', async () => {
  const calls: unknown[] = [];
  const client = { get: async (payload: unknown) => {
    calls.push(payload);
    return { getReadableStream: () => Readable.from([Buffer.from('abc'), Buffer.from('def')]) };
  } } as unknown as Parameters<typeof downloadFeishuMessageResource>[0];
  const result = await downloadFeishuMessageResource(client, { messageId: 'om-message', fileKey: 'file-key', type: 'file' });
  assert.equal(result.toString(), 'abcdef');
  assert.deepEqual(calls, [{ params: { type: 'file' }, path: { message_id: 'om-message', file_key: 'file-key' } }]);
  const large = { get: async () => ({ getReadableStream: () => Readable.from([Buffer.alloc(20 * 1024 * 1024 + 1)]) }) } as unknown as Parameters<typeof downloadFeishuMessageResource>[0];
  await assert.rejects(() => downloadFeishuMessageResource(large, { messageId: 'm', fileKey: 'k', type: 'file' }),
    (error: unknown) => error instanceof IntakeError && error.code === 'INTAKE_SIZE_LIMIT');
  const controller = new AbortController();
  const pending = { get: async () => new Promise<never>(() => {}) } as unknown as Parameters<typeof downloadFeishuMessageResource>[0];
  const downloading = downloadFeishuMessageResource(pending, { messageId: 'm', fileKey: 'k', type: 'file', signal: controller.signal });
  controller.abort();
  await assert.rejects(downloading, (error: unknown) => error instanceof IntakeError && error.code === 'INTAKE_CANCELLED');
});

test('isolated parser is terminated on timeout and abort', async () => {
  await assert.rejects(() => parseIsolated('pdf', pdf(), undefined, 1),
    (error: unknown) => error instanceof IntakeError && error.code === 'INTAKE_TIMEOUT');
  const controller = new AbortController();
  const running = parseIsolated('pdf', pdf(), controller.signal);
  controller.abort();
  await assert.rejects(running, (error: unknown) => error instanceof IntakeError && error.code === 'INTAKE_CANCELLED');
});
