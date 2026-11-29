#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { CrewDb } from '../dist/apps/server/src/store/db.js';
import { FeishuDocSink } from '../dist/apps/server/src/gateway/feishu-doc-sink.js';

const [mode, databasePath, projectId, artifactId, oldMarkdownPath] = process.argv.slice(2);
if (!['preview', 'apply'].includes(mode) || !databasePath || !projectId || !artifactId || !oldMarkdownPath) {
  throw new Error('Usage: node --env-file=.env.local scripts/feishu-doc-migrate.mjs preview|apply <database-path> <project-id> <artifact-id> <old-markdown-path>');
}
const appId = process.env.FEISHU_APP_ID;
const appSecret = process.env.FEISHU_APP_SECRET;
if (!appId || !appSecret) throw new Error('FEISHU_APP_ID and FEISHU_APP_SECRET are required');
const db = new CrewDb(databasePath);
try {
  const project = db.getProject(projectId);
  if (!project) throw new Error('PROJECT_NOT_FOUND');
  const markdown = await readFile(oldMarkdownPath, 'utf8');
  const sink = new FeishuDocSink(db, appId, appSecret, project.feishu_domain === 'lark' ? 'lark' : 'feishu');
  const result = mode === 'preview'
    ? await sink.previewLegacyMigration(project, artifactId, markdown)
    : await sink.migrateLegacy(project, artifactId, markdown);
  console.log(JSON.stringify({ status: mode === 'preview' ? 'migration_preview_passed' : 'migration_applied',
    docId: result.docId, revision: result.revision,
    sections: Array.isArray(result.sections) ? result.sections.length : result.sections }, null, 2));
} finally {
  db.close();
}
