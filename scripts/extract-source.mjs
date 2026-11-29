import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const architecture = readFileSync(join(root, 'docs/source/02-CrewOS-技术架构与施工图深度拆解.md'), 'utf8');
const roles = readFileSync(join(root, 'docs/source/04-CrewOS-角色本体规范与标杆团队包全量样板.md'), 'utf8');

function write(rel, body) {
  const target = join(root, rel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body.trimEnd() + '\n');
}

const schema = architecture.match(/apps\/server\/src\/store\/schema\.sql[^\n]*\n\n```sql\n([\s\S]*?)\n```/);
if (!schema) throw new Error('schema source block missing');
write('apps/server/src/store/schema.sql', schema[1]);

for (const [label, rel] of [
  ['crew.yaml', 'crews/fullstack-product-crew/crew.yaml'],
  ['workflow.yaml', 'crews/fullstack-product-crew/workflow.yaml'],
  ['evals/promptfooconfig.yaml', 'crews/fullstack-product-crew/evals/promptfooconfig.yaml'],
]) {
  const pos = roles.indexOf('crews/fullstack-product-crew/' + label);
  if (pos < 0) throw new Error(`missing ${label}`);
  const tail = roles.slice(pos);
  const match = tail.match(/\n+`{3,4}yaml\n([\s\S]*?)\n`{3,4}/);
  if (!match) throw new Error(`missing fenced content for ${label}`);
  write(rel, match[1]);
}

const headings = [...roles.matchAll(/> \*\*代码清单 · Markdown · roles\/([^/]+)\/([^\n*]+)\*\*/g)];
for (const h of headings) {
  const role = h[1];
  const next = roles.slice(h.index + h[0].length).match(/\n```markdown\n([\s\S]*?)\n```/);
  if (!next) throw new Error(`missing role block ${role}`);
  const body = next[1];
  const skill = h[2].match(/skills\/([^/]+)\/SKILL\.md/);
  if (skill) {
    write(`crews/fullstack-product-crew/roles/${role}/skills/${skill[1]}/SKILL.md`, body);
  } else {
    const parts = [...body.matchAll(/^# --- ([^\n]+) ---\n/gm)];
    for (let i = 0; i < parts.length; i++) {
      const start = parts[i].index + parts[i][0].length;
      const end = i + 1 < parts.length ? parts[i + 1].index : body.length;
      write(`crews/fullstack-product-crew/roles/${role}/${parts[i][1]}`, body.slice(start, end));
    }
  }
}
