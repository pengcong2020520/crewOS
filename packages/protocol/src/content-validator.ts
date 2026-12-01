import path from 'node:path';

export type DraftContentValidator = 'contains_zod_or_json_schema' | 'contains_mermaid_block';

function htmlAttribute(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

/** Check explicit script/link references against opted-in declared paths. */
export function declaredClientAssetFailure(artifactId: string, htmlPath: string, html: string,
  availablePaths: readonly string[]): string | undefined {
  const declared = new Set(availablePaths);
  const htmlDir = path.posix.dirname(htmlPath);
  for (const match of html.matchAll(/<(script|link|base)\b([^>]*)>/gi)) {
    const kind = match[1]!.toLowerCase();
    const attrs = match[2]!;
    if (kind === 'base') {
      if (htmlAttribute(attrs, 'href') !== undefined) return `STATIC_ASSET_UNDECLARED: ${artifactId}`;
      continue;
    }
    if (kind === 'link' && !/\b(?:stylesheet|modulepreload)\b/i.test(htmlAttribute(attrs, 'rel') ?? '')) continue;
    const ref = htmlAttribute(attrs, kind === 'script' ? 'src' : 'href');
    if (ref === undefined) continue;
    const clean = ref.trim().split(/[?#]/, 1)[0]!;
    if (!clean) return `STATIC_ASSET_UNDECLARED: ${artifactId}`;
    if (clean.startsWith('//') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(clean)) {
      return `STATIC_ASSET_UNDECLARED: ${artifactId}`;
    }
    const candidates = clean.startsWith('/')
      ? [path.posix.normalize(path.posix.join(htmlDir, clean.slice(1))), path.posix.normalize(clean.slice(1))]
      : [path.posix.normalize(path.posix.join(htmlDir, clean))];
    if (!candidates.some((candidate) => declared.has(candidate))) return `STATIC_ASSET_UNDECLARED: ${artifactId}`;
  }
  return undefined;
}

/** Ignore quoted text when checking for explicit placeholder comments or empty assertions. */
export function placeholderCodeFailure(artifactId: string, content: string): string | undefined {
  const comments: string[] = [];
  let code = '';
  for (let i = 0; i < content.length;) {
    const ch = content[i]!;
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      code += ' ';
      i++;
      while (i < content.length) {
        const current = content[i]!;
        code += current === '\n' ? '\n' : ' ';
        i++;
        if (current === '\\' && i < content.length) { code += ' '; i++; continue; }
        if (current === quote) break;
      }
      continue;
    }
    const lineComment = content.startsWith('//', i);
    const blockComment = content.startsWith('/*', i);
    const htmlComment = content.startsWith('<!--', i);
    if (lineComment || blockComment || htmlComment) {
      const end = lineComment ? content.indexOf('\n', i + 2)
        : content.indexOf(blockComment ? '*/' : '-->', i + (blockComment ? 2 : 4));
      const stop = end < 0 ? content.length : end + (lineComment ? 0 : blockComment ? 2 : 3);
      const comment = content.slice(i, stop);
      comments.push(comment);
      code += comment.replace(/[^\n]/g, ' ');
      i = stop;
      continue;
    }
    code += ch;
    i++;
  }
  if (comments.some((comment) => /\b(?:TODO|FIXME)\s*:/i.test(comment))
    || /\bexpect\s*\(\s*true\s*\)\s*\.toBe\s*\(\s*true\s*\)|\bassert\s*\.\s*ok\s*\(\s*true\s*\)/.test(code)) {
    return `PLACEHOLDER_CODE: ${artifactId}`;
  }
  return undefined;
}

function hasClosedMermaidBlock(content: string): boolean {
  let fenceLength = 0;
  let mermaid = false;
  for (const line of content.split(/\r?\n/)) {
    const marker = line.match(/^[ \t]*(`{3,})([^`]*)$/);
    if (!marker) continue;
    if (!fenceLength) {
      fenceLength = marker[1]!.length;
      mermaid = marker[2]!.trim() === 'mermaid';
    } else if (marker[1]!.length >= fenceLength && !marker[2]!.trim()) {
      if (mermaid) return true;
      fenceLength = 0;
      mermaid = false;
    }
  }
  return false;
}

// A synced Markdown artifact is composed before the delivery outbox runs. Its
// author cannot know whether that later external write succeeded or failed.
// Match a document as the nearby subject, object, or prepositional object of
// the delivery action. An unrelated action elsewhere in the sentence must not
// make a business-scope statement look like a document-delivery claim.
function claimsDocumentDelivery(clause: string): boolean {
  // “已经在飞书创建文档” names the platform before the document exists.
  if (/(?:已经|尚未|暂未|仍未|还未|未曾|没有|已|未)(?:在|于|向)飞书(?:平台|云空间)?(?:上|中)?(?:创建|新建|更新|同步|发布)(?:了|过)?(?:一份|这份|该|同一份|新)?文档/.test(clause)) return true;
  const document = /(?:飞书(?:云)?文档|云文档|外部文档(?:系统)?|第三方文档(?:系统)?)/g;
  for (const match of clause.matchAll(document)) {
    const before = clause.slice(0, match.index);
    const after = clause.slice(match.index! + match[0].length);
    // These are names of software components, not the document being delivered.
    if (/^(?:同步(?:模块|接口|服务|流程|代码|状态)|接口|权限(?:申请流程|模块|接口|服务|代码)|模块|服务|适配器|SDK|API)/.test(after)) continue;
    // “未访问或修改任何外部文档系统” / “已修改飞书文档”.
    if (/(?:已经|尚未|暂未|仍未|还未|未曾|没有|已|未)(?:实际|直接)?(?:访问|修改|更新|同步|写入|创建|发布)(?:(?:或|、|和)(?:访问|修改|更新|同步|写入|创建|发布))?(?:了|过|任何|该|此|这份|同一份|全部|所有|到|至){0,4}$/.test(before)) return true;
    // “已向飞书云文档写入” / “已在外部文档系统完成原位修改”.
    if (/(?:已经|尚未|暂未|仍未|还未|未曾|没有|已|未)(?:在|向|对|把|将|给|通过)$/.test(before)
      && /^(?:中|里|内|上)?(?:访问|修改|更新|同步|写入|创建|发布|完成.{0,12}(?:修改|更新|同步|写入|创建|发布))/.test(after)) return true;
    // “飞书文档已同步” / “飞书云文档同步成功”.
    if (/^(?:已经|尚未|暂未|仍未|还未|未曾|没有|已|未)(?:(?:被|由).{0,12})?(?:访问|修改|更新|同步|写入|创建|发布|完成.{0,12}(?:修改|更新|同步|写入|创建|发布))/.test(after)) return true;
    if (/^(?:同步|更新|写入|发布)(?:成功|失败|完成|中断)/.test(after)) return true;
  }
  // The bare “文档尚未同步” also refers to delivery, without a service name.
  return /文档(?:已经|尚未|暂未|仍未|还未|未曾|没有|已|未)(?:同步|更新|写入|发布)/.test(clause);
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
  if (validator === 'contains_mermaid_block' && !hasClosedMermaidBlock(content)) return `MERMAID_REQUIRED: ${artifactId}`;
  return undefined;
}
