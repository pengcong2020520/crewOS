import { mkdirSync, copyFileSync, cpSync } from 'node:fs';
import { dirname } from 'node:path';
const target = new URL('../dist/apps/server/src/store/schema.sql', import.meta.url);
mkdirSync(dirname(target.pathname), { recursive: true });
copyFileSync(new URL('../apps/server/src/store/schema.sql', import.meta.url), target);
cpSync(new URL('../apps/server/src/web/public/', import.meta.url),
  new URL('../dist/apps/server/src/web/public/', import.meta.url), { recursive: true });
const standard = new URL('../dist/docs/reference/project-document-standard.md', import.meta.url);
mkdirSync(dirname(standard.pathname), { recursive: true });
copyFileSync(new URL('../docs/reference/project-document-standard.md', import.meta.url), standard);
