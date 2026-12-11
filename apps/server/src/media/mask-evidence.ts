import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import type { PrivacyMaskManifest, PrivacySourceProbe } from './privacy-mask.js';

const SHA = /^[a-f0-9]{64}$/;
const REASONS = new Set(['browser-chrome', 'browser-avatar', 'account-name', 'feishu-workspace', 'popup', 'private-text', 'other-private-ui']);
const SOURCES = new Set(['local-ocr', 'local-vision', 'fixed-geometry']);

export interface MaskBinding {
  sourceSha256: string;
  derivativeSha256: string;
  manifestSha256: string;
  qcSha256: string;
}

/** C9 supplies an implementation backed by its durable owner-review record. */
export interface MaskApprovalVerifier {
  verifyApproved(binding: Readonly<MaskBinding>): boolean;
}

export interface MaskEvidenceFiles {
  sourceSha256: string;
  derivativePath: string;
  manifestPath: string;
  qcPath: string;
  /** EDL v2 also binds the evidence to hashes in the validated plan. */
  expected?: Partial<Omit<MaskBinding, 'sourceSha256'>>;
  approvalVerifier: MaskApprovalVerifier;
}

function fail(code: string): never { throw new Error(code); }
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function positiveInteger(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) > 0; }
function nonnegativeInteger(value: unknown): value is number { return Number.isSafeInteger(value) && (value as number) >= 0; }
function validRect(value: unknown, width: number, height: number): boolean {
  if (!record(value)) return false;
  const { x, y, width: w, height: h } = value;
  return nonnegativeInteger(x) && nonnegativeInteger(y) && positiveInteger(w) && positiveInteger(h)
    && x + w <= width && y + h <= height;
}

function hashedRegularFile(file: string, maxBytes: number, keepBytes = false): { sha256: string; bytes?: Buffer } {
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file)) fail('MASK_EVIDENCE_INVALID');
    const before = lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.size <= 0 || before.size > maxBytes) fail('MASK_EVIDENCE_INVALID');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) fail('MASK_EVIDENCE_INVALID');
      const hash = createHash('sha256');
      const buffer = Buffer.allocUnsafe(64 * 1024);
      const chunks: Buffer[] = [];
      let total = 0;
      for (;;) {
        const count = readSync(fd, buffer, 0, buffer.length, null);
        if (count === 0) break;
        total += count;
        if (total > maxBytes) fail('MASK_EVIDENCE_INVALID');
        hash.update(buffer.subarray(0, count));
        if (keepBytes) chunks.push(Buffer.from(buffer.subarray(0, count)));
      }
      if (total !== before.size) fail('MASK_EVIDENCE_INVALID');
      return { sha256: hash.digest('hex'), ...(keepBytes ? { bytes: Buffer.concat(chunks) } : {}) };
    } finally { closeSync(fd); }
  } catch (error) {
    if (error instanceof Error && error.message === 'MASK_EVIDENCE_INVALID') throw error;
    fail('MASK_EVIDENCE_INVALID');
  }
}

function evidenceJson(file: string): { value: Record<string, unknown>; sha256: string } {
  const result = hashedRegularFile(file, 1_000_000, true);
  try {
    const value: unknown = JSON.parse(result.bytes!.toString('utf8'));
    if (!record(value)) fail('MASK_EVIDENCE_INVALID');
    return { value, sha256: result.sha256 };
  } catch { fail('MASK_EVIDENCE_INVALID'); }
}

function validManifest(value: Record<string, unknown>, sourceSha256: string): value is Record<string, unknown> & PrivacyMaskManifest {
  const probe = value.probe;
  if (value.schemaVersion !== 1 || value.sourceSha256 !== sourceSha256 || value.mask !== 'opaque-black'
    || !record(probe) || !positiveInteger(probe.width) || !positiveInteger(probe.height)
    || probe.width * probe.height > 16_000_000 || !positiveInteger(probe.frameCount) || probe.frameCount > 18_000
    || !positiveInteger(probe.frameRateNum) || !positiveInteger(probe.frameRateDen)
    || probe.constantFrameRate !== true || (probe.displayRotationDeg !== 0 && probe.displayRotationDeg !== 180)
    || typeof probe.durationSec !== 'number' || !Number.isFinite(probe.durationSec) || probe.durationSec <= 0
    || Math.abs(probe.durationSec - probe.frameCount * probe.frameRateDen / probe.frameRateNum)
      > probe.frameRateDen / probe.frameRateNum
    || !nonnegativeInteger(value.paddingPx) || value.paddingPx > 256
    || typeof value.confidenceThreshold !== 'number' || value.confidenceThreshold < 0.5 || value.confidenceThreshold > 1
    || !Array.isArray(value.segments) || value.segments.length < 1 || value.segments.length > 150) return false;
  const verifiedProbe = probe as unknown as PrivacySourceProbe;
  const threshold = value.confidenceThreshold as number;
  const frameSec = (frame: number): number => frame * verifiedProbe.frameRateDen / verifiedProbe.frameRateNum;
  return value.segments.every((segment: unknown) => record(segment)
    && nonnegativeInteger(segment.startFrame) && nonnegativeInteger(segment.endFrame)
    && segment.startFrame <= segment.endFrame && segment.endFrame < verifiedProbe.frameCount
    && typeof segment.startSec === 'number' && typeof segment.endSec === 'number'
    && Math.abs(segment.startSec - frameSec(segment.startFrame)) <= 0.000002
    && Math.abs(segment.endSec - frameSec(segment.endFrame + 1)) <= 0.000002
    && validRect(segment.sourceRect, verifiedProbe.width, verifiedProbe.height)
    && typeof segment.confidence === 'number' && segment.confidence >= threshold
    && segment.confidence <= 1 && REASONS.has(String(segment.reason)) && SOURCES.has(String(segment.source))
    && (segment.trackId === undefined || (typeof segment.trackId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(segment.trackId))));
}

/** Shared C1 file, byte, schema and approval gate for the C2 brief and C3 renderer. */
export function verifyC1MaskEvidence(input: MaskEvidenceFiles): { binding: MaskBinding; manifest: PrivacyMaskManifest } {
  if (!SHA.test(input.sourceSha256) || !input.approvalVerifier || typeof input.approvalVerifier.verifyApproved !== 'function') {
    fail('MASK_EVIDENCE_INVALID');
  }
  const manifest = evidenceJson(input.manifestPath);
  const qc = evidenceJson(input.qcPath);
  const derivativeSha256 = hashedRegularFile(input.derivativePath, 2_147_483_648).sha256;
  const binding: MaskBinding = {
    sourceSha256: input.sourceSha256, derivativeSha256,
    manifestSha256: manifest.sha256, qcSha256: qc.sha256,
  };
  const expected = input.expected;
  if (expected?.derivativeSha256 !== undefined && expected.derivativeSha256 !== derivativeSha256) fail('MASK_EVIDENCE_INPUT_MISMATCH');
  if ((expected?.manifestSha256 !== undefined && expected.manifestSha256 !== manifest.sha256)
    || (expected?.qcSha256 !== undefined && expected.qcSha256 !== qc.sha256)
    || derivativeSha256 === input.sourceSha256 || !validManifest(manifest.value, input.sourceSha256)
    || qc.value.schemaVersion !== 1 || qc.value.status !== 'PASS' || qc.value.derivativeSha256 !== derivativeSha256
    || qc.value.framesChecked !== manifest.value.probe.frameCount
    || !positiveInteger(qc.value.ocrRegionsChecked)
    || typeof qc.value.ocrProviderId !== 'string' || !qc.value.ocrProviderId.trim()) fail('MASK_EVIDENCE_MISMATCH');
  if (input.approvalVerifier.verifyApproved(binding) !== true) fail('MASK_NOT_APPROVED');
  return { binding, manifest: manifest.value };
}
