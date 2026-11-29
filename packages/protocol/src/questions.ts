export interface ClarifyQuestion {
  id: string;
  question: string;
  reason: string;
  options: Array<{ key: string; label: string }>;
  default_option: string;
}

export function validateClarifyQuestions(value: unknown): ClarifyQuestion[] {
  if (!Array.isArray(value) || value.length > 3) throw new Error('TOO_MANY_CLARIFY_QUESTIONS');
  const ids = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object') throw new Error('CLARIFY_QUESTION_INVALID');
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(row.id) || ids.has(row.id)) throw new Error('CLARIFY_QUESTION_ID_INVALID');
    ids.add(row.id);
    if (typeof row.question !== 'string' || !row.question.trim() || typeof row.reason !== 'string' || !row.reason.trim()) throw new Error('CLARIFY_QUESTION_INVALID');
    if (!Array.isArray(row.options) || row.options.length < 2 || row.options.length > 4) throw new Error('CLARIFY_OPTIONS_INVALID');
    const keys = new Set<string>();
    for (const option of row.options) {
      if (!option || typeof option !== 'object') throw new Error('CLARIFY_OPTIONS_INVALID');
      const choice = option as Record<string, unknown>;
      if (typeof choice.key !== 'string' || !/^[A-D]$/.test(choice.key) || keys.has(choice.key) ||
        typeof choice.label !== 'string' || !choice.label.trim()) throw new Error('CLARIFY_OPTIONS_INVALID');
      keys.add(choice.key);
    }
    if (typeof row.default_option !== 'string' || !keys.has(row.default_option)) throw new Error('CLARIFY_QUESTION_DEFAULT_MISSING');
  }
  return value as ClarifyQuestion[];
}
