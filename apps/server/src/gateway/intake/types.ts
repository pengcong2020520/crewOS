export type AttachmentKind = 'pdf' | 'docx' | 'xlsx' | 'png' | 'jpeg';
export type IntakeStatus = 'ready' | 'needs_vision' | 'failed' | 'cancelled';

export interface SourceLocation {
  page?: number;
  headingPath?: string[];
  table?: number;
  sheet?: string;
  row?: number;
  columns?: string[];
}

export interface ParsedBlock {
  kind: 'page' | 'heading' | 'paragraph' | 'table' | 'row' | 'image_description';
  locator: SourceLocation;
  text: string;
}

export interface ParsedAttachment {
  kind: AttachmentKind;
  mimeType: string;
  markdown: string;
  blocks: ParsedBlock[];
  warnings: string[];
  metadata?: Record<string, string | number>;
}

export interface IntakeResult {
  sourceId: string;
  status: IntakeStatus;
  fileSha256?: string;
  cacheKey?: string;
  parsed?: ParsedAttachment;
  errorCode?: string;
  reusedCache: boolean;
}

export interface VisionDescription {
  description: string;
  model: string;
  costUsd: number;
  uncertainty?: string;
}

export interface VisionProvider {
  id: string;
  version: string;
  maxCostUsd: number;
  describe(input: { bytes: Buffer; mimeType: string; signal?: AbortSignal }): Promise<VisionDescription>;
}

export class IntakeError extends Error {
  constructor(readonly code: string) { super(code); }
}
