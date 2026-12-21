import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mdPath = resolve(root, 'knowledge', 'SWIFT_KNOWLEDGE_DEMO.md');
const outPath = resolve(root, 'functions', 'api', '_swift_knowledge.js');

const content = readFileSync(mdPath, 'utf8').replace(/\r\n/g, '\n').trim();
const js = `// AUTO-GENERATED from knowledge/SWIFT_KNOWLEDGE_DEMO.md by scripts/sync-knowledge.mjs
// Edit knowledge/SWIFT_KNOWLEDGE_DEMO.md to update Swifty's knowledge base.

export const SWIFT_KNOWLEDGE_DOC = ${JSON.stringify(content)};
`;

writeFileSync(outPath, js, 'utf8');
console.log('[sync-knowledge] Synced knowledge/SWIFT_KNOWLEDGE_DEMO.md -> functions/api/_swift_knowledge.js');
