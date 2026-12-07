export interface AuditDefect {
  id?: string;
  severity: 'P0' | 'P1';
  summary: string;
  path?: string;
  reproduction?: string;
}

export interface ParsedAuditVerdict {
  declaredVerdict: 'PASS' | 'BLOCK' | 'INVALID';
  effectiveVerdict: 'PASS' | 'BLOCK' | 'INVALID';
  downgradedFromBlock: boolean;
  hasStructuredSeverity: boolean;
  p0Defects: AuditDefect[];
  p1Defects: AuditDefect[];
  p2Suggestions: string[];
}

const nonePattern = /^(?:无|暂无|没有|none|n\/a|null|0|-|—)$/i;

function cleanText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if (!trimmed || nonePattern.test(trimmed)) return undefined;
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed;
}

function normalizeDefect(item: unknown, severity: 'P0' | 'P1', index: number): AuditDefect | undefined {
  if (typeof item === 'string') {
    const summary = cleanText(item, 400);
    return summary ? { id: `${severity}-${index + 1}`, severity, summary } : undefined;
  }
  if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
  const record = item as Record<string, unknown>;
  const summary = cleanText(record.summary ?? record.description ?? record.title ?? record.message, 400);
  if (!summary) return undefined;
  const id = cleanText(record.id, 40) ?? `${severity}-${index + 1}`;
  const path = cleanText(record.path ?? record.file, 160);
  const reproduction = cleanText(record.reproduction ?? record.repro ?? record.evidence, 300);
  return {
    id,
    severity,
    summary,
    ...(path ? { path } : {}),
    ...(reproduction ? { reproduction } : {}),
  };
}

function normalizeSuggestion(item: unknown): string | undefined {
  if (typeof item === 'string') return cleanText(item, 300);
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    return cleanText(record.summary ?? record.description ?? record.title ?? record.message, 300);
  }
  return undefined;
}

function parseJsonSeverityBlock(report: string): {
  p0Defects: AuditDefect[];
  p1Defects: AuditDefect[];
  p2Suggestions: string[];
} | undefined {
  const fencePattern = /```json\s*\r?\n([\s\S]*?)```/gi;
  for (const match of report.matchAll(fencePattern)) {
    const body = match[1]?.trim();
    if (!body) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { continue; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.p0Defects) && !Array.isArray(record.p1Defects) && !Array.isArray(record.p2Suggestions)) {
      continue;
    }
    const p0Defects = (Array.isArray(record.p0Defects) ? record.p0Defects : [])
      .map((item, idx) => normalizeDefect(item, 'P0', idx))
      .filter((item): item is AuditDefect => Boolean(item))
      .slice(0, 12);
    const p1Defects = (Array.isArray(record.p1Defects) ? record.p1Defects : [])
      .map((item, idx) => normalizeDefect(item, 'P1', idx))
      .filter((item): item is AuditDefect => Boolean(item))
      .slice(0, 12);
    const p2Suggestions = (Array.isArray(record.p2Suggestions) ? record.p2Suggestions : [])
      .map(normalizeSuggestion)
      .filter((item): item is string => Boolean(item))
      .slice(0, 16);
    return { p0Defects, p1Defects, p2Suggestions };
  }
  return undefined;
}

function parseMarkdownSeverity(report: string): {
  found: boolean;
  p0Defects: AuditDefect[];
  p1Defects: AuditDefect[];
  p2Suggestions: string[];
} {
  let found = false;
  let currentSection: 'P0' | 'P1' | 'P2' | undefined;
  let inFence = false;
  const p0Defects: AuditDefect[] = [];
  const p1Defects: AuditDefect[] = [];
  const p2Suggestions: string[] = [];

  for (const rawLine of report.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;

    const heading = line.match(/^#{2,4}\s*\[?(P[012])\]?(?:\b|[\s:：\-（(])/i);
    if (heading) {
      currentSection = heading[1]!.toUpperCase() as 'P0' | 'P1' | 'P2';
      found = true;
      continue;
    }
    if (/^#{1,4}\s+/.test(line)) {
      currentSection = undefined;
      continue;
    }

    const tagged = line.match(/^(?:[-*+]\s+|\d+\.\s+)?\[?(P[012])\]?\s*[:：\-]\s*(.+)$/i);
    if (tagged) {
      found = true;
      const level = tagged[1]!.toUpperCase() as 'P0' | 'P1' | 'P2';
      const text = cleanText(tagged[2], 400);
      if (!text) continue;
      if (level === 'P0' && p0Defects.length < 12) p0Defects.push({ id: `P0-${p0Defects.length + 1}`, severity: 'P0', summary: text });
      else if (level === 'P1' && p1Defects.length < 12) p1Defects.push({ id: `P1-${p1Defects.length + 1}`, severity: 'P1', summary: text });
      else if (level === 'P2' && p2Suggestions.length < 16) p2Suggestions.push(text.slice(0, 300));
      continue;
    }

    if (currentSection) {
      const bullet = line.match(/^(?:[-*+]\s+|\d+\.\s+)(.+)$/);
      if (!bullet) continue;
      const text = cleanText(bullet[1], 400);
      if (!text) continue;
      if (currentSection === 'P0' && p0Defects.length < 12) p0Defects.push({ id: `P0-${p0Defects.length + 1}`, severity: 'P0', summary: text });
      else if (currentSection === 'P1' && p1Defects.length < 12) p1Defects.push({ id: `P1-${p1Defects.length + 1}`, severity: 'P1', summary: text });
      else if (currentSection === 'P2' && p2Suggestions.length < 16) p2Suggestions.push(text.slice(0, 300));
    }
  }

  return { found, p0Defects, p1Defects, p2Suggestions };
}

/**
 * Parses an audit report's VERDICT line and optional structured P0/P1/P2 metadata.
 * Only P0 (security/auth bypass/crash/approved-boundary violation) and P1 (contract/
 * black-box test failure) may block delivery; P2-only recommendations converge to PASS.
 */
export function parseAuditVerdict(report: string): ParsedAuditVerdict {
  const verdictMatch = report.match(/^VERDICT:\s*(PASS|BLOCK)\b/);
  if (!verdictMatch) {
    return {
      declaredVerdict: 'INVALID',
      effectiveVerdict: 'INVALID',
      downgradedFromBlock: false,
      hasStructuredSeverity: false,
      p0Defects: [],
      p1Defects: [],
      p2Suggestions: [],
    };
  }
  const declaredVerdict = verdictMatch[1] as 'PASS' | 'BLOCK';
  const jsonMeta = parseJsonSeverityBlock(report);
  const mdMeta = jsonMeta ? undefined : parseMarkdownSeverity(report);
  const hasStructuredSeverity = Boolean(jsonMeta || mdMeta?.found);
  const p0Defects = jsonMeta?.p0Defects ?? mdMeta?.p0Defects ?? [];
  const p1Defects = jsonMeta?.p1Defects ?? mdMeta?.p1Defects ?? [];
  const p2Suggestions = jsonMeta?.p2Suggestions ?? mdMeta?.p2Suggestions ?? [];

  if (declaredVerdict === 'PASS') {
    if (p0Defects.length > 0 || p1Defects.length > 0) {
      return {
        declaredVerdict,
        effectiveVerdict: 'BLOCK',
        downgradedFromBlock: false,
        hasStructuredSeverity,
        p0Defects,
        p1Defects,
        p2Suggestions,
      };
    }
    return {
      declaredVerdict,
      effectiveVerdict: 'PASS',
      downgradedFromBlock: false,
      hasStructuredSeverity,
      p0Defects,
      p1Defects,
      p2Suggestions,
    };
  }

  // declaredVerdict === 'BLOCK'
  if (hasStructuredSeverity && p0Defects.length === 0 && p1Defects.length === 0) {
    return {
      declaredVerdict,
      effectiveVerdict: 'PASS',
      downgradedFromBlock: true,
      hasStructuredSeverity: true,
      p0Defects: [],
      p1Defects: [],
      p2Suggestions,
    };
  }

  return {
    declaredVerdict,
    effectiveVerdict: 'BLOCK',
    downgradedFromBlock: false,
    hasStructuredSeverity,
    p0Defects,
    p1Defects,
    p2Suggestions,
  };
}

export function isAuditVerdictPassed(report: string): boolean {
  return parseAuditVerdict(report).effectiveVerdict === 'PASS';
}

export function isAuditVerdictBlocked(report: string): boolean {
  return parseAuditVerdict(report).effectiveVerdict === 'BLOCK';
}

export function fallbackBlockSummary(report: string): string {
  const lines = report.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !/^VERDICT:/.test(line));
  const summary = lines.slice(0, 3).join(' ').replace(/\s+/g, ' ').trim();
  return summary ? summary.slice(0, 320) : 'Audit blocked without structured defect details';
}
