import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureFreshIndex, openIndex, syncIndex } from '../src/index.mjs';
import { loadRegistry, saveRegistry } from '../src/registry.mjs';
import {
  normalizeQueryForFts,
  readNote,
  reciprocalRankFusion,
  routeContext,
  searchNotes,
} from '../src/search.mjs';

function makeTempFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-search-'));
  const vaultDir = path.join(tmp, 'vault');
  const cacheDir = path.join(tmp, 'cache');
  fs.mkdirSync(path.join(vaultDir, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(vaultDir, 'contracts'), { recursive: true });
  fs.mkdirSync(path.join(vaultDir, 'gotchas'), { recursive: true });

  saveRegistry(vaultDir, {
    version: 1,
    vault_name: 'test-vault',
    discovery: { roots: [], exclude_patterns: [] },
    projects: [
      {
        slug: 'orders-api',
        name: 'Orders API',
        root_path: '/nonexistent/orders-api',
        cbm_project: 'orders-api',
        summary: 'Order intake and fulfilment API',
        tags: ['nodejs'],
      },
      {
        slug: 'billing-worker',
        name: 'Billing Worker',
        root_path: '/nonexistent/billing-worker',
        cbm_project: 'billing-worker',
        summary: 'Asynchronous billing and invoicing worker',
        tags: ['queue'],
      },
    ],
  });

  fs.writeFileSync(
    path.join(vaultDir, 'projects', 'orders-api.md'),
    `---
id: projects/orders-api
kind: project
title: Orders API Architecture
projects: [orders-api]
tags: [deploy, selfhost, миграции]
status: active
summary: Деплой и миграции базы данных Postgres для Orders API.
---

## Архитектура
Сервис запускается в Docker Compose. Перед стартом выполняются миграции базы данных.

## Invariants
- Never skip pre-start migrations.

## Code Pointers
- \`deploy/docker-compose.yml\`
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(vaultDir, 'contracts', 'order-events.md'),
    `---
id: contracts/order-events
kind: contract
title: Order Event Contract
projects: [orders-api, billing-worker]
tags: [webhook, events, security]
status: active
verified_commits:
  orders-api: "11111111"
  billing-worker: "22222222"
summary: Shared order event payload schema and signature header validation.
---

## Security
Validate X-Signature-Hmac on every POST request.

## Decisions
- Use idempotency keys on event_id to avoid duplicate handling.
`,
    'utf8'
  );

  fs.writeFileSync(
    path.join(vaultDir, 'gotchas', 'sqlite-wal.md'),
    `---
id: gotchas/sqlite-wal
kind: gotcha
title: SQLite WAL Locking Gotcha
projects: [billing-worker]
tags: [sqlite, wal, concurrency]
status: active
summary: Always set busy_timeout=3000 in WAL mode to avoid SQLITE_BUSY errors.
---

## Details
Short-lived CLI commands collide with MCP server reads unless busy_timeout is configured.
`,
    'utf8'
  );

  return { tmp, vaultDir, cacheDir };
}

test('normalizeQueryForFts safely escapes FTS5 syntax and builds RU/EN prefix clauses', () => {
  const norm = normalizeQueryForFts('C++ "unterminated OR NOT foo:bar миграция (deploy)');
  assert.ok(norm.tokens.includes('миграция'));
  assert.ok(norm.tokens.includes('deploy'));
  assert.match(norm.strictQuery, /"миграци"\*/);
  assert.match(norm.strictQuery, /"deploy"\*/);
  assert.ok(norm.orQuery.includes(' OR '));
});

test('incremental sync indexes, skips unchanged, updates edited, deletes removed, and writes catalog', (t) => {
  const { tmp, vaultDir, cacheDir } = makeTempFixture();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const s1 = syncIndex(vaultDir, cacheDir, { writeCatalog: true });
  assert.equal(s1.indexed, 3);
  assert.equal(s1.unchanged, 0);
  assert.equal(s1.deleted, 0);
  assert.equal(s1.total_docs, 3);
  assert.ok(fs.existsSync(path.join(vaultDir, 'catalog.md')));

  // Second sync without edits should skip all 3 files
  const s2 = syncIndex(vaultDir, cacheDir);
  assert.equal(s2.indexed, 0);
  assert.equal(s2.unchanged, 3);

  // Lazy sync skips within interval
  const lazy = ensureFreshIndex(vaultDir, cacheDir, { minSyncIntervalMs: 60000 });
  assert.equal(lazy.skipped, true);

  // Modify one file and delete one file
  const gotchaPath = path.join(vaultDir, 'gotchas', 'sqlite-wal.md');
  fs.unlinkSync(gotchaPath);
  const apiPath = path.join(vaultDir, 'projects', 'orders-api.md');
  fs.appendFileSync(apiPath, '\nUpdated section note.\n', 'utf8');
  const futureTime = new Date(Date.now() + 2000);
  fs.utimesSync(apiPath, futureTime, futureTime);

  const s3 = syncIndex(vaultDir, cacheDir);
  assert.equal(s3.indexed, 1);
  assert.equal(s3.unchanged, 1);
  assert.equal(s3.deleted, 1);
  assert.equal(s3.total_docs, 2);
});

test('FTS5 search supports Russian inflections, English queries, OR fallback, metadata filters, and RRF fusion', (t) => {
  const { tmp, vaultDir, cacheDir } = makeTempFixture();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  syncIndex(vaultDir, cacheDir);
  const db = openIndex(cacheDir);
  t.after(() => db.close());
  const registry = loadRegistry(vaultDir);

  // Russian inflection query: "миграция" should match "миграции"
  const ruRes = searchNotes(db, registry, { query: 'миграция базы' });
  assert.ok(ruRes.results.length >= 1);
  assert.equal(ruRes.results[0].uri, 'kb://projects/orders-api');
  // Pointer shape check (compact pointer only, no full body dump)
  assert.equal('body' in ruRes.results[0], false);
  assert.ok(ruRes.results[0].abs_path);
  assert.ok(ruRes.results[0].freshness);

  // Special characters & reserved keywords must not throw FTS5 error
  const tricky = searchNotes(db, registry, { query: 'NOT OR "SQLITE_BUSY" (WAL:mode)' });
  assert.ok(tricky.results.some((r) => r.uri === 'kb://gotchas/sqlite-wal'));

  // Metadata filter by kind and project
  const filtered = searchNotes(db, registry, { query: 'webhook', project: 'billing-worker', kind: 'contract' });
  assert.equal(filtered.results.length, 1);
  assert.equal(filtered.results[0].uri, 'kb://contracts/order-events');

  // RRF fusion unit check
  const fused = reciprocalRankFusion(
    [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    [{ id: 'c' }, { id: 'a' }, { id: 'd' }],
    60
  );
  assert.equal(fused[0].id, 'a');
  assert.equal(fused[1].id, 'c');
  assert.equal(fused.length, 4);

  // Pluggable VectorScorer boosts a doc via RRF
  const mockVectorScorer = {
    score() {
      return [
        { id: 'gotchas/sqlite-wal', score: 0.99 },
        { id: 'contracts/order-events', score: 0.5 },
      ];
    },
  };
  const hybrid = searchNotes(db, registry, {
    query: 'webhook',
    vectorScorer: mockVectorScorer,
  });
  assert.ok(hybrid.results.some((r) => r.uri === 'kb://gotchas/sqlite-wal'));
});

test('OR fallback runs after kind/project/tags filters even when strict AND is saturated by another kind', (t) => {
  const { tmp, vaultDir, cacheDir } = makeTempFixture();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Contract matches both query tokens (strict AND) but is excluded by kind=gotcha.
  fs.writeFileSync(
    path.join(vaultDir, 'contracts', 'alpha-beta.md'),
    `---
id: contracts/alpha-beta
kind: contract
title: Alpha Beta Contract
projects: [orders-api]
tags: [alpha, beta]
status: active
summary: Alpha beta payload contract details.
---

## Decisions
- Alpha and beta fields are both required.
`,
    'utf8'
  );
  // Gotcha matches only one token, so it is reachable only via OR fallback.
  fs.writeFileSync(
    path.join(vaultDir, 'gotchas', 'alpha-only.md'),
    `---
id: gotchas/alpha-only
kind: gotcha
title: Alpha Only Gotcha
projects: [orders-api]
tags: [alpha]
status: active
watched_paths:
  orders-api: ["src/**"]
summary: Alpha retry loop must cap backoff attempts.
---

## Details
Handle alpha failures with a bounded retry count.
`,
    'utf8'
  );

  syncIndex(vaultDir, cacheDir);
  const db = openIndex(cacheDir);
  t.after(() => db.close());
  const registry = loadRegistry(vaultDir);

  const res = searchNotes(db, registry, { query: 'alpha beta', kind: 'gotcha', limit: 1 });
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].uri, 'kb://gotchas/alpha-only');
  const scoped = searchNotes(db, registry, { query: 'alpha beta', files: ['src/a.js'], limit: 1 });
  assert.equal(scoped.results[0]?.uri, 'kb://gotchas/alpha-only');
});

test('routeContext returns L0 catalog + top-3 pointers and readNote supports card, capsule, and Cyrillic section', (t) => {
  const { tmp, vaultDir, cacheDir } = makeTempFixture();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  syncIndex(vaultDir, cacheDir);
  const db = openIndex(cacheDir);
  t.after(() => db.close());
  const registry = loadRegistry(vaultDir);

  const route = routeContext(db, registry, { query: 'webhook', max_tokens: 450 });
  assert.equal(route.catalog.length, 2);
  assert.ok(route.text.includes('cbm=orders-api'));
  assert.ok(route.pointers.length >= 1 && route.pointers.length <= 3);
  assert.ok(route.tokens <= 450);

  const capsule = readNote(db, registry, { uri: 'kb://projects/orders-api', format: 'capsule' });
  assert.equal(capsule.found, true);
  assert.match(capsule.text, /Never skip pre-start migrations/);
  assert.match(capsule.text, /docker-compose\.yml/);

  // Cyrillic section lookup by Cyrillic heading OR transliterated anchor
  const secRu = readNote(db, registry, { uri: 'projects/orders-api', section: 'Архитектура' });
  assert.equal(secRu.found, true);
  assert.match(secRu.text, /Docker Compose/);

  const secLat = readNote(db, registry, { uri: 'kb://projects/orders-api#arkhitektura' });
  assert.equal(secLat.found, true);
  assert.match(secLat.text, /Docker Compose/);
});

test('routeContext filters project catalog case-insensitively, preserves cross-repo freshness, and reports unknown slugs', (t) => {
  const { tmp, vaultDir, cacheDir } = makeTempFixture();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  syncIndex(vaultDir, cacheDir);
  const db = openIndex(cacheDir);
  t.after(() => db.close());
  const registry = loadRegistry(vaultDir);

  // No project filter keeps the full all-project catalog.
  const all = routeContext(db, registry, { query: 'webhook', max_tokens: 450 });
  assert.deepEqual(all.catalog.map((c) => c.slug), ['orders-api', 'billing-worker']);
  assert.match(all.text, /^- orders-api\b/m);
  assert.match(all.text, /^- billing-worker\b/m);

  // Explicit project slug filters both the catalog structure and rendered catalog text.
  const filtered = routeContext(db, registry, { project: 'ORDERS-API', max_tokens: 450 });
  assert.deepEqual(filtered.catalog.map((c) => c.slug), ['orders-api']);
  assert.match(filtered.text, /^- orders-api\b/m);
  assert.doesNotMatch(filtered.text, /^- billing-worker\b/m);
  assert.ok(filtered.pointers.length > 0);
  assert.ok(filtered.pointers.every((p) => p.projects.map((x) => x.toLowerCase()).includes('orders-api')));
  assert.ok(!filtered.pointers.some((p) => p.uri === 'kb://gotchas/sqlite-wal'));

  // Cross-repo pointers retain their projects and freshness evidence for every repo.
  const shared = routeContext(db, registry, { query: 'webhook', project: 'orders-api', max_tokens: 450 });
  const sharedPointer = shared.pointers.find((p) => p.uri === 'kb://contracts/order-events');
  assert.ok(sharedPointer);
  assert.deepEqual(sharedPointer.projects, ['orders-api', 'billing-worker']);
  assert.match(sharedPointer.freshness, /orders-api:missing/);
  assert.match(sharedPointer.freshness, /billing-worker:missing/);
  assert.match(shared.text, /orders-api:missing; billing-worker:missing/);

  const partial = { ...registry, projects: registry.projects.filter(p => p.slug !== 'orders-api') };
  const unregistered = routeContext(db, partial, { project: 'orders-api', query: 'webhook' });
  assert.equal(unregistered.catalog.length, 0);
  assert.ok(unregistered.pointers.some(p => p.uri === 'kb://contracts/order-events'));

  // Unknown slug produces a clear no-match without leaked catalog, pointers, or lessons.
  const unknown = routeContext(db, registry, { query: 'webhook', project: 'Ghost', max_tokens: 450 });
  assert.equal(unknown.catalog.length, 0);
  assert.equal(unknown.pointers.length, 0);
  assert.equal(unknown.lessons.length, 0);
  assert.match(unknown.text, /no project matching "Ghost"/);
  assert.doesNotMatch(unknown.text, /^- (orders-api|billing-worker)\b/m);
});
