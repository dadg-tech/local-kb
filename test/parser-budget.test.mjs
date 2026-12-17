import test from 'node:test';
import assert from 'node:assert/strict';
import { enforceBudget, estimateTokens, packPointers } from '../src/budget.mjs';
import { parseNote, slugifyHeading } from '../src/parser.mjs';

test('parser extracts frontmatter, wikilinks, Latin & Cyrillic sections, and capsule fields', () => {
  const md = `---
id: projects/orders-api
kind: project
title: Orders API Self-Host
projects: [orders-api]
tags: [deploy, selfhost]
status: active
summary: Main order service deployed via Docker Compose.
verified_commits:
  orders-api: "24f89431"
watched_paths:
  orders-api:
    - deploy/**
---

See [[contracts/order-events|Order Event Contract]] and [[gotchas/sqlite-wal#locking]].

## Архитектура и деплой
Runs behind Caddy with automatic TLS.

\`\`\`bash
# This comment inside code block must NOT become a heading
## Not a section
docker compose up -d
\`\`\`

## Инварианты
- Never expose Postgres port 5432 publicly.
- Migrations run before web container boots.

## Code Pointers
- \`deploy/docker-compose.yml\` — production services
- \`src/db/migrate.ts\` — migration runner

### Decisions
- Keep SQLite out of production web tier; use Postgres 16.
`;

  const doc = parseNote(md, { relPath: 'projects/orders-api.md', absPath: '/tmp/vault/projects/orders-api.md' });
  assert.equal(doc.id, 'projects/orders-api');
  assert.equal(doc.kind, 'project');
  assert.deepEqual(doc.projects, ['orders-api']);
  assert.deepEqual(doc.links, ['contracts/order-events', 'gotchas/sqlite-wal']);

  const anchors = doc.sections.map((s) => s.anchor);
  assert.deepEqual(anchors, [
    'arkhitektura-i-deploy',
    'invarianty',
    'code-pointers',
    'decisions',
  ]);
  // Verify heading inside fenced code block was ignored
  assert.ok(!doc.sections.some((s) => s.heading.includes('Not a section')));

  assert.equal(doc.capsule.summary, 'Main order service deployed via Docker Compose.');
  assert.equal(doc.capsule.invariants.length, 2);
  assert.equal(doc.capsule.code_pointers.length, 2);
  assert.equal(doc.capsule.decisions.length, 1);
  assert.equal(slugifyHeading('Деплой и настройка'), 'deploy-i-nastroyka');
});

test('estimateTokens estimates Cyrillic more conservatively than Latin', () => {
  const latin = 'a'.repeat(100);
  const cyrillic = 'а'.repeat(100);
  assert.ok(estimateTokens(cyrillic) > estimateTokens(latin));
  assert.equal(estimateTokens(''), 0);
});

test('enforceBudget strictly guarantees output <= maxTokens and appends truncation hint', () => {
  const longText = Array.from({ length: 80 }, (_, i) => `Line ${i}: Подробное описание сервиса и контракта #${i}.`).join('\n');
  const maxTokens = 120;
  const res = enforceBudget(longText, maxTokens, { hint: 'Use section="#invariants".' });

  assert.equal(res.truncated, true);
  assert.ok(res.tokens <= maxTokens, `expected ${res.tokens} <= ${maxTokens}`);
  assert.ok(estimateTokens(res.text) <= maxTokens);
  assert.match(res.text, /\[truncated:/);
  assert.match(res.text, /section="#invariants"/);

  // Even an extreme tiny cap must never exceed maxTokens
  const tiny = enforceBudget(longText, 8);
  assert.equal(tiny.truncated, true);
  assert.ok(estimateTokens(tiny.text) <= 8);

  // Under-cap text is untouched
  const shortRes = enforceBudget('short text', 100);
  assert.equal(shortRes.truncated, false);
  assert.equal(shortRes.text, 'short text');
});

test('packPointers packs items within budget and reports omittedCount', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    uri: `kb://gotchas/item-${i}`,
    title: `Gotcha item number ${i} with descriptive text`,
    gist: `Important operational rule #${i} to remember during deploy.`,
  }));
  const packed = packPointers(items, 120);
  assert.equal(packed.truncated, true);
  assert.ok(packed.items.length > 0 && packed.items.length < items.length);
  assert.equal(packed.omittedCount, items.length - packed.items.length);
  assert.ok(packed.tokens <= 120);
});
