export type DraftContentValidator = 'contains_zod_or_json_schema' | 'contains_mermaid_block';

// Keep the agent's preflight and the workflow's final publication gate identical.
export function contentValidationFailure(validator: DraftContentValidator, artifactId: string, content: string): string | undefined {
  if (validator === 'contains_zod_or_json_schema'
    && !/z\.(?:object|string|number|array)\s*\(|"type"\s*:\s*"object"/.test(content)) {
    return `SCHEMA_REQUIRED: ${artifactId}`;
  }
  if (validator === 'contains_mermaid_block' && !content.includes('```mermaid')) return `MERMAID_REQUIRED: ${artifactId}`;
  return undefined;
}
