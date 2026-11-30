import { createHash } from 'node:crypto';

export interface SourceArtifactBytes { id: string; bytes: Uint8Array }

const sourceHashPattern = /^v2:[a-f0-9]{64}$/;

/** Hash an ordered artifact set with explicit boundaries, including its schema version. */
export function hashSourceArtifacts(artifacts: readonly SourceArtifactBytes[]): string {
  const hash = createHash('sha256').update('crewos-source-artifacts-v2\0');
  const count = Buffer.alloc(8);
  count.writeBigUInt64BE(BigInt(artifacts.length));
  hash.update(count);
  for (const artifact of artifacts) {
    const id = Buffer.from(artifact.id, 'utf8');
    const lengths = Buffer.alloc(16);
    lengths.writeBigUInt64BE(BigInt(id.length), 0);
    lengths.writeBigUInt64BE(BigInt(artifact.bytes.length), 8);
    hash.update(lengths).update(id).update(artifact.bytes);
  }
  return `v2:${hash.digest('hex')}`;
}

export function isCurrentSourceHash(value: unknown): value is string {
  return typeof value === 'string' && sourceHashPattern.test(value);
}
