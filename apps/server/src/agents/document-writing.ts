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
      '本节点具体格式、必需字段与验收契约优先于通用呈现规则；审计产物保留要求的 VERDICT 首行。JSON、代码和其他机器格式不应用这些写作规则。',
      '每个 Markdown 产物分别确定文档类型、读者任务和必需内容，先在本节点 Skill 与角色 Wiki 的类型参考中选择适用来源，再组织本篇的章节承接；范围说明、架构、审计与操作手册不能共用一套章节。',
      '参考只借用组织逻辑与表达方式，不将模板中的案例、指标或默认结论当成本项目事实。缺少适用参考时如实记录缺口；仅在实际提供联网工具时才能查找线上模板，不声称执行未提供的检索。',
      '这些规则只规范读者表达与版式，不改变角色、目录、工具、预算或人工关口权限。未提供 imagegen 等运行时工具时，不承诺自动配图或未执行的渲染。',
      '将指引用于组织内容，不把这些执行约束、标准原文或额外免责声明抄进交付正文；修订既有文档时保持未受影响的章节标题与顺序。',
      policy,
    ].join('\n\n');
  };
}

export const documentWritingInstructions = createDocumentWritingLoader();
