import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertSafePath } from '../../../../../packages/core-guard/src/access.js';
import type { CrewDb } from '../../store/db.js';
import { parseIsolated } from './isolated-parser.js';
import type { AttachmentKind, IntakeResult, ParsedAttachment, VisionProvider } from './types.js';
import { IntakeError } from './types.js';
import { validateAttachment } from './validate.js';

const CONTRACT_VERSION = '1';
const PARSER_VERSION: Record<AttachmentKind, string> = {
  pdf: 'pdfjs-dist@6.5.438',
  docx: 'mammoth@1.13.0',
  xlsx: 'crewos-ooxml@1',
  png: 'vision@1',
  jpeg: 'vision@1',
};

export interface IntakeInput {
  projectId: string;
  messageId: string;
  resourceKey: string;
  fileName: string;
  resourceType?: 'image' | 'file';
  resourceIndex?: number;
  declaredMimeType?: string;
  bytes?: Buffer;
  loadBytes?: (signal?: AbortSignal) => Promise<Buffer>;
  signal?: AbortSignal;
  visionAuthorized?: boolean;
  visionBudgetUsd?: number;
}

export type IntakeIntent = Pick<IntakeInput, 'projectId' | 'messageId' | 'resourceKey' | 'fileName' |
  'resourceType' | 'resourceIndex' | 'declaredMimeType'>;

export interface IntakeParserOptions {
  snapshotRoot: string;
  parserVersionSuffix?: string;
  parse?: (kind: AttachmentKind, bytes: Buffer, signal?: AbortSignal) => Promise<ParsedAttachment>;
  vision?: VisionProvider;
}

interface LedgerRow {
  source_id: string;
  project_id: string;
  status: string;
  cache_key: string | null;
  content_sha256: string;
  error_code: string | null;
  detected_mime: string | null;
}
interface CacheRow { parsed_json: string; }

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}
function errorCode(error: unknown): string {
  if (error instanceof IntakeError) return error.code;
  if (error instanceof Error && error.name === 'AbortError') return 'INTAKE_CANCELLED';
  return 'INTAKE_FAILED';
}
function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new IntakeError('INTAKE_CANCELLED');
}

export class IntakeParser {
  constructor(private readonly db: CrewDb, private readonly options: IntakeParserOptions) {}

  // Synchronous so a caller can reserve every resource in the same transaction
  // as the project message, before acknowledging the Feishu event.
  reserve(input: IntakeIntent): void {
    if (!input.messageId || !input.resourceKey || !input.fileName || !this.db.getProject(input.projectId)) {
      throw new IntakeError('INTAKE_INVALID_IDENTITY');
    }
    this.ledger(input);
  }

  private ledger(input: IntakeInput): LedgerRow {
    const now = new Date().toISOString();
    this.db.raw.prepare(`INSERT OR IGNORE INTO source_ledger
      (source_id,project_id,kind,locator,content_sha256,snapshot_path,fetched_at,
       message_id,resource_key,resource_type,resource_index,original_name,declared_mime,status,locator_json,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        `src_${randomUUID().replaceAll('-', '')}`, input.projectId, 'attachment', `feishu:${input.messageId}:${input.resourceKey}`,
        '', '', now, input.messageId, input.resourceKey, input.resourceType ?? null, input.resourceIndex ?? null,
        path.basename(input.fileName).slice(0, 256),
        input.declaredMimeType ?? null, 'pending', '[]', now,
      );
    const row = this.db.raw.prepare('SELECT * FROM source_ledger WHERE project_id=? AND message_id=? AND resource_key=?')
      .get(input.projectId, input.messageId, input.resourceKey) as unknown as LedgerRow | undefined;
    if (!row) throw new IntakeError('INTAKE_LEDGER_FAILED');
    return row;
  }

  private setStatus(sourceId: string, values: {
    status: string; fileSha256?: string; snapshotPath?: string; mimeType?: string;
    cacheKey?: string; locators?: unknown[]; errorCode?: string;
  }): void {
    this.db.raw.prepare(`UPDATE source_ledger SET status=?,content_sha256=COALESCE(?,content_sha256),
      snapshot_path=COALESCE(?,snapshot_path),detected_mime=COALESCE(?,detected_mime),
      cache_key=?,locator_json=?,error_code=?,updated_at=? WHERE source_id=?`).run(
      values.status, values.fileSha256 ?? null, values.snapshotPath ?? null, values.mimeType ?? null,
      values.cacheKey ?? null, JSON.stringify(values.locators ?? []), values.errorCode ?? null,
      new Date().toISOString(), sourceId,
    );
  }

  private cached(cacheKey: string): ParsedAttachment | undefined {
    const row = this.db.raw.prepare('SELECT parsed_json FROM media_parse_cache WHERE cache_key=?')
      .get(cacheKey) as unknown as CacheRow | undefined;
    if (!row) return undefined;
    this.db.raw.prepare('UPDATE media_parse_cache SET last_hit_at=? WHERE cache_key=?').run(new Date().toISOString(), cacheKey);
    return JSON.parse(row.parsed_json) as ParsedAttachment;
  }

  private async snapshot(projectId: string, hash: string, kind: AttachmentKind, bytes: Buffer): Promise<string> {
    await mkdir(this.options.snapshotRoot, { recursive: true, mode: 0o700 });
    const dir = await assertSafePath(this.options.snapshotRoot, projectId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const destination = await assertSafePath(this.options.snapshotRoot,
      path.join(projectId, `${hash}.${kind === 'jpeg' ? 'jpg' : kind}`));
    const temporary = `${destination}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
      await rename(temporary, destination);
    } finally { await rm(temporary, { force: true }); }
    return destination;
  }

  async ingest(input: IntakeInput): Promise<IntakeResult> {
    if (!input.messageId || !input.resourceKey || !input.fileName || !this.db.getProject(input.projectId)) {
      throw new IntakeError('INTAKE_INVALID_IDENTITY');
    }
    const ledger = this.ledger(input);
    if (input.signal?.aborted || this.db.getProject(input.projectId)?.status === 'stopped') {
      if (ledger.status !== 'ready' && ledger.status !== 'needs_vision') {
        this.setStatus(ledger.source_id, { status: 'cancelled', errorCode: 'INTAKE_CANCELLED' });
      }
      return { sourceId: ledger.source_id, status: 'cancelled', errorCode: 'INTAKE_CANCELLED', reusedCache: false };
    }
    if (ledger.status === 'needs_vision' && (!input.visionAuthorized || !this.options.vision)) {
      return { sourceId: ledger.source_id, status: 'needs_vision', fileSha256: ledger.content_sha256,
        errorCode: !input.visionAuthorized ? 'INTAKE_VISION_FORBIDDEN' : 'INTAKE_VISION_UNAVAILABLE', reusedCache: true };
    }
    if (ledger.status === 'ready' && ledger.cache_key) {
      if (ledger.detected_mime?.startsWith('image/') && !input.visionAuthorized) {
        return { sourceId: ledger.source_id, status: 'needs_vision', fileSha256: ledger.content_sha256,
          errorCode: 'INTAKE_VISION_FORBIDDEN', reusedCache: true };
      }
      const parsed = this.cached(ledger.cache_key);
      if (parsed) return { sourceId: ledger.source_id, status: 'ready', fileSha256: ledger.content_sha256,
        cacheKey: ledger.cache_key, parsed, reusedCache: true };
    }
    let fileSha256: string | undefined;
    let snapshotPath: string | undefined;
    let mimeType: string | undefined;
    let cacheKey: string | undefined;
    try {
      checkAbort(input.signal);
      if (this.db.getProject(input.projectId)?.status === 'stopped') throw new IntakeError('INTAKE_CANCELLED');
      const raw = input.bytes ?? await input.loadBytes?.(input.signal);
      if (!raw) throw new IntakeError('INTAKE_RESOURCE_MISSING');
      checkAbort(input.signal);
      const validated = validateAttachment({ fileName: input.fileName, declaredMimeType: input.declaredMimeType,
        bytes: raw, allowNamelessImage: input.resourceType === 'image' && input.fileName === 'image',
        allowNamelessFile: input.resourceType === 'file' && input.fileName === 'unnamed' });
      mimeType = validated.mimeType;
      fileSha256 = sha256(raw);
      snapshotPath = await this.snapshot(input.projectId, fileSha256, validated.kind, raw);
      checkAbort(input.signal);
      const parserId = validated.kind === 'png' || validated.kind === 'jpeg'
        ? input.visionAuthorized && this.options.vision ? this.options.vision.id : 'vision-required'
        : validated.kind;
      const parserVersion = validated.kind === 'png' || validated.kind === 'jpeg'
        ? this.options.vision?.version ?? PARSER_VERSION[validated.kind] : PARSER_VERSION[validated.kind];
      cacheKey = sha256(JSON.stringify([fileSha256, parserId, parserVersion, this.options.parserVersionSuffix ?? '', CONTRACT_VERSION]));
      let parsed = this.cached(cacheKey);
      if (parsed) {
        this.setStatus(ledger.source_id, { status: 'ready', fileSha256, snapshotPath, mimeType, cacheKey,
          locators: parsed.blocks.map((block) => block.locator) });
        return { sourceId: ledger.source_id, status: 'ready', fileSha256, cacheKey, parsed, reusedCache: true };
      }
      if (validated.kind === 'png' || validated.kind === 'jpeg') {
        const vision = this.options.vision;
        if (!input.visionAuthorized || !vision) {
          this.setStatus(ledger.source_id, { status: 'needs_vision', fileSha256, snapshotPath, mimeType,
            errorCode: !input.visionAuthorized ? 'INTAKE_VISION_FORBIDDEN' : 'INTAKE_VISION_UNAVAILABLE' });
          return { sourceId: ledger.source_id, status: 'needs_vision', fileSha256, reusedCache: false,
            errorCode: !input.visionAuthorized ? 'INTAKE_VISION_FORBIDDEN' : 'INTAKE_VISION_UNAVAILABLE' };
        }
        const project = this.db.getProject(input.projectId)!;
        const remaining = Math.min(input.visionBudgetUsd ?? Infinity, project.budget_limit_usd - project.spent_usd);
        if (!Number.isFinite(vision.maxCostUsd) || vision.maxCostUsd < 0 || remaining < vision.maxCostUsd) {
          throw new IntakeError('INTAKE_VISION_BUDGET');
        }
        const response = await vision.describe({ bytes: raw, mimeType, signal: input.signal });
        if (!Number.isFinite(response.costUsd) || response.costUsd < 0) throw new IntakeError('INTAKE_VISION_USAGE_INVALID');
        this.db.addCost(input.projectId, response.costUsd);
        if (response.costUsd > vision.maxCostUsd || !response.description.trim() || response.description.length > 20_000 ||
          !response.model.trim()) throw new IntakeError('INTAKE_VISION_RESPONSE_INVALID');
        parsed = {
          kind: validated.kind, mimeType, markdown: response.description,
          blocks: [{ kind: 'image_description', locator: {}, text: response.description }],
          warnings: response.uncertainty ? [response.uncertainty] : [],
          metadata: { model: response.model, costUsd: response.costUsd },
        };
      } else {
        parsed = await (this.options.parse ?? parseIsolated)(validated.kind, raw, input.signal);
      }
      checkAbort(input.signal);
      if (this.db.getProject(input.projectId)?.status === 'stopped') throw new IntakeError('INTAKE_CANCELLED');
      this.db.transaction(() => {
        this.db.raw.prepare(`INSERT OR IGNORE INTO media_parse_cache
          (cache_key,file_sha256,parser_id,parser_version,contract_version,mime_type,parsed_json,parsed_markdown,last_hit_at,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`).run(cacheKey!, fileSha256!, parserId, parserVersion, CONTRACT_VERSION,
          mimeType!, JSON.stringify(parsed), parsed.markdown, new Date().toISOString(), new Date().toISOString());
        this.setStatus(ledger.source_id, { status: 'ready', fileSha256, snapshotPath, mimeType, cacheKey,
          locators: parsed!.blocks.map((block) => block.locator) });
      });
      this.db.emitEvent(input.projectId, 'attachment_ready', { sourceId: ledger.source_id, messageId: input.messageId,
        kind: validated.kind, fileSha256, cacheKey }, `attachment:${ledger.source_id}:${cacheKey}`);
      return { sourceId: ledger.source_id, status: 'ready', fileSha256, cacheKey, parsed, reusedCache: false };
    } catch (error) {
      const code = errorCode(error);
      const status = code === 'INTAKE_CANCELLED' ? 'cancelled' : 'failed';
      this.setStatus(ledger.source_id, { status, fileSha256, snapshotPath, mimeType, errorCode: code });
      this.db.emitEvent(input.projectId, 'attachment_failed', { sourceId: ledger.source_id, messageId: input.messageId, code },
        `attachment-failed:${ledger.source_id}:${code}`);
      return { sourceId: ledger.source_id, status, ...(fileSha256 ? { fileSha256 } : {}),
        errorCode: code, reusedCache: false };
    }
  }

  getParsed(projectId: string, sourceId: string, visionAuthorized = false): ParsedAttachment | undefined {
    const row = this.db.raw.prepare('SELECT kind,detected_mime,cache_key,status FROM source_ledger WHERE project_id=? AND source_id=?')
      .get(projectId, sourceId) as { kind: string; detected_mime: string | null; cache_key: string | null; status: string } | undefined;
    if (!row || row.status !== 'ready') return undefined;
    if (row.detected_mime?.startsWith('image/') && !visionAuthorized) throw new IntakeError('INTAKE_VISION_FORBIDDEN');
    if (!row.cache_key) throw new IntakeError('SOURCE_PARSE_CACHE_UNAVAILABLE');
    const parsed = this.cached(row.cache_key);
    if (!parsed) throw new IntakeError('SOURCE_PARSE_CACHE_UNAVAILABLE');
    return parsed;
  }
}
