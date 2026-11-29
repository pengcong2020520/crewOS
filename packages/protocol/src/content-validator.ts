export type DraftContentValidator = 'contains_zod_or_json_schema' | 'contains_mermaid_block';

// A synced Markdown artifact is composed before the delivery outbox runs. Its
// author cannot know whether that later external write succeeded or failed.
// Check status assertions, while leaving business scope statements alone.
export function docDeliveryClaimFailure(artifactId: string, content: string): string | undefined {
  let inFence = false;
  for (const line of content.split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    for (const sentence of line.split(/[。；;]/)) {
      const target = /(?:飞书(?:云)?文档|云文档|外部文档(?:系统)?|第三方文档(?:系统)?)/.test(sentence);
      const claimedAction = /(?:已经|尚未|未曾|没有|已|未)(?:(?:在|对|向|由|把|实际|直接|成功).{0,28})?(?:访问|修改|更新|同步|写入|创建|发布|完成.{0,12}(?:修改|更新|同步|写入|创建|发布))/.test(sentence);
      const selfReport = /(?:本次|本轮|本文|本稿|本说明|本产物|本交付|本节点|当前节点|我们|我)/.test(sentence);
      const documentReport = /(?:飞书(?:云)?文档|云文档|外部文档(?:系统)?|第三方文档(?:系统)?).{0,24}(?:已经|尚未|未曾|没有|已|未)(?:(?:在|对|向|由|把|实际|直接|成功).{0,28})?(?:访问|修改|更新|同步|写入|创建|发布|完成.{0,12}(?:修改|更新|同步|写入|创建|发布))/.test(sentence);
      if (target && claimedAction && (selfReport || documentReport)) return `DOC_DELIVERY_STATUS_CLAIM: ${artifactId}`;
    }
  }
  return undefined;
}

// Keep the agent's preflight and the workflow's final publication gate identical.
export function contentValidationFailure(validator: DraftContentValidator, artifactId: string, content: string): string | undefined {
  if (validator === 'contains_zod_or_json_schema'
    && !/z\.(?:object|string|number|array)\s*\(|"type"\s*:\s*"object"/.test(content)) {
    return `SCHEMA_REQUIRED: ${artifactId}`;
  }
  if (validator === 'contains_mermaid_block' && !content.includes('```mermaid')) return `MERMAID_REQUIRED: ${artifactId}`;
  return undefined;
}
