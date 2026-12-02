import { readFile } from 'node:fs/promises';
import type { ArtifactDefinition } from '../../../../packages/protocol/src/crew.js';

const startMarker = '<!-- crewos:document-writing:v1:start -->';
const endMarker = '<!-- crewos:document-writing:v1:end -->';
const summaryTitle = '项目文档写作标准 v1';
const maximumSummaryBytes = 6000;
const canonicalStandard = new URL('../../../../docs/reference/project-document-standard.md', import.meta.url);

/** Only the explicitly delimited runtime summary enters a model request. */
export function parseDocumentWritingSummary(markdown: string): string {
  if (markdown.split(startMarker).length !== 2 || markdown.split(endMarker).length !== 2) {
    throw new Error('DOCUMENT_WRITING_STANDARD_MARKERS_INVALID');
  }
  const start = markdown.indexOf(startMarker) + startMarker.length;
  const end = markdown.indexOf(endMarker);
  if (end < start) throw new Error('DOCUMENT_WRITING_STANDARD_MARKERS_INVALID');
  const summary = markdown.slice(start, end).trim();
  if (!summary) throw new Error('DOCUMENT_WRITING_STANDARD_EMPTY');
  if (summary.split(/\r?\n/, 1)[0] !== summaryTitle) throw new Error('DOCUMENT_WRITING_STANDARD_VERSION_INVALID');
  if (Buffer.byteLength(summary, 'utf8') > maximumSummaryBytes) throw new Error('DOCUMENT_WRITING_STANDARD_TOO_LARGE');
  return summary;
}

/** A reader can be injected by offline contract tests; production uses one fixed asset. */
export function createDocumentWritingLoader(readStandard: () => Promise<string> = () => readFile(canonicalStandard, 'utf8')):
  (outputs: readonly Pick<ArtifactDefinition, 'id' | 'path'>[]) => Promise<string> {
  let summary: Promise<string> | undefined;
  return async outputs => {
    const documents = outputs.filter(artifact => /\.md$/i.test(artifact.path));
    if (!documents.length) return '';
    summary ??= (async () => {
      let markdown: string;
      try { markdown = await readStandard(); }
      catch { throw new Error('DOCUMENT_WRITING_STANDARD_UNAVAILABLE'); }
      return parseDocumentWritingSummary(markdown);
    })();
    const policy = await summary;
    return [
      '## 本节点 Markdown 产物写作指引',
      '仅适用于以下声明产物：',
      ...documents.map(artifact => `- ${JSON.stringify({ artifactId: artifact.id, path: artifact.path })}`),
      '本节点具体格式、必需字段与验收契约优先于通用呈现规则；审计产物保留要求的 VERDICT 首行。JSON、代码和其他机器格式不应用此文档模板。',
      '这些规则只规范读者表达与版式，不改变角色、目录、工具、预算或人工关口权限。未提供 imagegen 等运行时工具时，不承诺自动配图或未执行的渲染。',
      '将指引用于组织内容，不把这些执行约束、标准原文或额外免责声明抄进交付正文；修订既有文档时保持未受影响的章节标题与顺序。',
      policy,
    ].join('\n\n');
  };
}

export const documentWritingInstructions = createDocumentWritingLoader();
