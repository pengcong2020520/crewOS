export type DraftContentValidator = 'contains_zod_or_json_schema' | 'contains_mermaid_block';

// A synced Markdown artifact is composed before the delivery outbox runs. Its
// author cannot know whether that later external write succeeded or failed.
// Match a document as the nearby subject, object, or prepositional object of
// the delivery action. An unrelated action elsewhere in the sentence must not
// make a business-scope statement look like a document-delivery claim.
function claimsDocumentDelivery(clause: string): boolean {
  const document = /(?:飞书(?:云)?文档|云文档|外部文档(?:系统)?|第三方文档(?:系统)?)/g;
  for (const match of clause.matchAll(document)) {
    const before = clause.slice(0, match.index);
    const after = clause.slice(match.index! + match[0].length);
    // “未访问或修改任何外部文档系统” / “已修改飞书文档”.
    if (/(?:已经|尚未|未曾|没有|已|未)(?:实际|直接)?(?:访问|修改|更新|同步|写入|创建|发布)(?:(?:或|、|和)(?:访问|修改|更新|同步|写入|创建|发布))?(?:了|过|任何|该|此|这份|同一份|全部|所有){0,4}$/.test(before)) return true;
    // “已向飞书云文档写入” / “已在外部文档系统完成原位修改”.
    if (/(?:已经|尚未|未曾|没有|已|未)(?:在|向|对|把|将|给|通过)$/.test(before)
      && /^(?:中|里|内|上)?(?:访问|修改|更新|同步|写入|创建|发布|完成.{0,12}(?:修改|更新|同步|写入|创建|发布))/.test(after)) return true;
    // “飞书文档已同步” / “飞书云文档同步成功”.
    if (/^(?:已经|尚未|未曾|没有|已|未)(?:(?:被|由).{0,12})?(?:访问|修改|更新|同步|写入|创建|发布|完成.{0,12}(?:修改|更新|同步|写入|创建|发布))/.test(after)) return true;
    if (/^(?:同步|更新|写入|发布)(?:成功|失败|完成|中断)/.test(after)) return true;
  }
  // The bare “文档尚未同步” also refers to delivery, without a service name.
  return /文档(?:已经|尚未|未曾|没有|已|未)(?:同步|更新|写入|发布)/.test(clause);
}

export function docDeliveryClaimFailure(artifactId: string, content: string): string | undefined {
  let inFence = false;
  for (const line of content.split('\n')) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    for (const clause of line.split(/[，,。；;！？!?]/))
      if (claimsDocumentDelivery(clause)) return `DOC_DELIVERY_STATUS_CLAIM: ${artifactId}`;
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
