import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { captureNote } from '../src/capture.mjs';
import { indexSingleFile, openIndex, syncIndex } from '../src/index.mjs';
import { parseNote } from '../src/parser.mjs';
import { createDefaultProbeSpec, runProbe } from '../src/probe.mjs';
import { loadRegistry, saveRegistry } from '../src/registry.mjs';
import { readNote, routeContext, searchNotes } from '../src/search.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'kb.mjs');

function makeVault(tmp, projects = []) {
  const vaultDir = path.join(tmp, 'vault');
  const cacheDir = path.join(tmp, 'cache');
  for (const dir of ['projects', 'contracts', 'adr', 'gotchas']) {
    fs.mkdirSync(path.join(vaultDir, dir), { recursive: true });
  }
  saveRegistry(vaultDir, {
    version: 1,
    vault_name: 'probe-vault',
    discovery: { roots: [], exclude_patterns: [] },
    projects: projects.map((p) => ({
      slug: p.slug,
      name: p.name || p.slug,
      root_path: p.root_path || `/nonexistent/${p.slug}`,
      cbm_project: `test-${p.slug}`,
      summary: p.summary || `${p.slug} project`,
      tags: p.tags || [],
    })),
  });
  return { vaultDir, cacheDir };
}

function writeNote(vaultDir, relPath, frontmatter, body = 'Short body.\n') {
  const full = path.join(vaultDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const lines = ['---'];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (Array.isArray(value)) lines.push(`${key}: [${value.join(', ')}]`);
    else lines.push(`${key}: ${JSON.stringify(value)}`);
  }
  lines.push('---', '', body);
  fs.writeFileSync(full, lines.join('\n'), 'utf8');
  return full;
}

test('gotcha triad capture: rejects missing cue/evidence, accepts triad with lesson->summary fallback, and boosts cue in FTS5', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-triad-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { vaultDir, cacheDir } = makeVault(tmp, [{ slug: 'billing-worker', summary: 'Billing worker' }]);

  // Missing cue/evidence rejected
  const rejected = captureNote(vaultDir, cacheDir, {
    kind: 'gotcha',
    slug: 'missing-triad',
    title: 'Missing Triad',
    summary: 'Something broke once.',
    projects: ['billing-worker'],
    body: '## Invariants\n- Rule one.\n',
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.rejected, true);
  assert.ok(rejected.errors.some((e) => e.code === 'missing_cue'));
  assert.ok(rejected.errors.some((e) => e.code === 'missing_evidence'));
  assert.equal(fs.existsSync(path.join(vaultDir, 'gotchas', 'missing-triad.md')), false);

  // Too long cue/evidence rejected
  const tooLong = captureNote(vaultDir, cacheDir, {
    kind: 'gotcha',
    slug: 'too-long-triad',
    title: 'Too Long Triad',
    summary: 'Summary.',
    cue: 'c'.repeat(241),
    evidence: 'e'.repeat(401),
    projects: ['billing-worker'],
    body: '## Invariants\n- Rule one.\n',
  });
  assert.equal(tooLong.ok, false);
  assert.ok(tooLong.errors.some((e) => e.code === 'cue_too_long'));
  assert.ok(tooLong.errors.some((e) => e.code === 'evidence_too_long'));

  // Triad accepted; lesson satisfies omitted summary
  const captured = captureNote(vaultDir, cacheDir, {
    kind: 'gotcha',
    slug: 'compose-image-rollback',
    title: 'Compose Image Rollback',
    lesson: 'Persist BILLING_IMAGE in .env after deploy.',
    cue: 'docker compose image rollback resets worker tag',
    evidence: 'deploy log: rollback to billing-worker:rollback; commit c2414a2',
    projects: ['billing-worker'],
    tags: ['docker', 'compose'],
    body: '## Invariants\n- Persist image tag in `.env`.\n',
  });
  assert.equal(captured.ok, true);

  const doc = parseNote(fs.readFileSync(captured.abs_path, 'utf8'), {
    relPath: captured.rel_path,
    absPath: captured.abs_path,
  });
  assert.equal(doc.summary, 'Persist BILLING_IMAGE in .env after deploy.');
  assert.equal(doc.cue, 'docker compose image rollback resets worker tag');
  assert.equal(doc.evidence, 'deploy log: rollback to billing-worker:rollback; commit c2414a2');

  // Section fallback when frontmatter omits cue/evidence
  const sectionDoc = parseNote(
    `---\nid: gotchas/sections\nkind: gotcha\ntitle: Sections\nsummary: Summary.\n---\n\n## Cue\n- cold start webhook fails\n\n## Evidence\n\nerror: 502 bad gateway\n`,
    { relPath: 'gotchas/sections.md' }
  );
  assert.equal(sectionDoc.cue, 'cold start webhook fails');
  assert.equal(sectionDoc.evidence, 'error: 502 bad gateway');

  // Cue-only term is indexed in FTS5 and cue match ranks above body-only mention
  writeNote(vaultDir, 'gotchas/body-only.md', {
    id: 'gotchas/body-only',
    kind: 'gotcha',
    title: 'Body Only Note',
    projects: ['billing-worker'],
    tags: [],
    status: 'active',
    summary: 'Generic ops note.',
  }, 'Something mentions rollback only in the body text.\n');

  const db = openIndex(cacheDir);
  t.after(() => db.close());
  indexSingleFile(db, vaultDir, 'gotchas/body-only.md');
  const registry = loadRegistry(vaultDir);

  const found = searchNotes(db, registry, { query: 'rollback', kind: 'gotcha' });
  assert.equal(found.results.length, 2);
  assert.equal(found.results[0].uri, 'kb://gotchas/compose-image-rollback');
  assert.ok(found.results[0].cue.includes('compose image rollback'));
  assert.ok(found.text.includes('cue: docker compose image rollback'));

  const card = readNote(db, registry, { uri: 'kb://gotchas/compose-image-rollback', format: 'card' });
  assert.match(card.text, /cue: docker compose image rollback/);
  assert.match(card.text, /evidence: deploy log/);
  const capsule = readNote(db, registry, { uri: 'kb://gotchas/compose-image-rollback', format: 'capsule' });
  assert.match(capsule.text, /cue: docker compose image rollback/);
  assert.match(capsule.text, /evidence: deploy log/);
});

test('openIndex migrates an existing v1 SQLite DB to v2 idempotently with 6-column docs_fts', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-migrate-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cacheDir = path.join(tmp, 'cache');
  const vaultDir = path.join(tmp, 'vault');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(path.join(vaultDir, 'gotchas'), { recursive: true });

  const oldDb = new DatabaseSync(path.join(cacheDir, 'index.sqlite'));
  oldDb.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE docs (
      id TEXT PRIMARY KEY,
      rel_path TEXT,
      abs_path TEXT,
      kind TEXT,
      title TEXT,
      projects_json TEXT,
      tags_json TEXT,
      status TEXT,
      summary TEXT,
      verified_commits_json TEXT,
      verified_at TEXT,
      watched_paths_json TEXT,
      links_json TEXT,
      body TEXT,
      mtime_ms INTEGER,
      sha256 TEXT
    );
    CREATE TABLE sections (doc_id TEXT, anchor TEXT, heading TEXT, level INTEGER, body TEXT, PRIMARY KEY (doc_id, anchor));
    CREATE VIRTUAL TABLE docs_fts USING fts5(
      id UNINDEXED,
      title,
      tags,
      summary,
      body,
      tokenize="unicode61 remove_diacritics 2"
    );
    CREATE TABLE repo_state (slug TEXT PRIMARY KEY, root_path TEXT, head_sha TEXT, head_short TEXT, branch TEXT, synced_at TEXT);
    CREATE TABLE vectors (doc_id TEXT PRIMARY KEY, model TEXT, dims INTEGER, vec BLOB);
  `);
  oldDb
    .prepare(
      `INSERT INTO docs (id, rel_path, abs_path, kind, title, projects_json, tags_json, status, summary, verified_commits_json, verified_at, watched_paths_json, links_json, body, mtime_ms, sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      'gotchas/legacy',
      'gotchas/legacy.md',
      '/tmp/legacy.md',
      'gotcha',
      'Legacy Gotcha',
      '["orders-api"]',
      '["docker"]',
      'active',
      'Legacy summary about compose.',
      '{}',
      '',
      '{}',
      '[]',
      'Legacy body with compose rollback details.',
      1,
      'abc'
    );
  oldDb
    .prepare(`INSERT INTO docs_fts (id, title, tags, summary, body) VALUES (?, ?, ?, ?, ?)`)
    .run('gotchas/legacy', 'Legacy Gotcha', 'docker orders-api', 'Legacy summary about compose.', 'Legacy body with compose rollback details.');
  oldDb.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', '1')`).run();
  oldDb.close();

  const db = openIndex(cacheDir);
  const cols = db.prepare(`PRAGMA table_info(docs)`).all().map((c) => c.name);
  assert.ok(cols.includes('cue'));
  assert.ok(cols.includes('evidence'));
  const ftsCols = db.prepare(`PRAGMA table_info(docs_fts)`).all().map((c) => c.name);
  assert.deepEqual(ftsCols, ['id', 'title', 'cue', 'tags', 'summary', 'body']);
  assert.equal(db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get().value, '2');

  const legacy = db.prepare(`SELECT cue, evidence FROM docs WHERE id = 'gotchas/legacy'`).get();
  assert.equal(legacy.cue, '');
  assert.equal(legacy.evidence, '');
  const ftsMatch = db
    .prepare(`SELECT id FROM docs_fts WHERE docs_fts MATCH '"compose"'`)
    .all();
  assert.equal(ftsMatch.length, 1);
  assert.equal(ftsMatch[0].id, 'gotchas/legacy');
  db.close();

  // Reopening is idempotent and new cue rows index into the 6-column table
  const reopened = openIndex(cacheDir);
  t.after(() => reopened.close());
  assert.equal(reopened.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get().value, '2');
  fs.writeFileSync(
    path.join(vaultDir, 'gotchas', 'new.md'),
    `---\nid: gotchas/new\nkind: gotcha\ntitle: New\nsummary: New summary.\ncue: unique-cue-token\nevidence: git log\n---\n\nBody.\n`,
    'utf8'
  );
  indexSingleFile(reopened, vaultDir, 'gotchas/new.md');
  const newMatch = reopened
    .prepare(`SELECT id FROM docs_fts WHERE docs_fts MATCH '"unique-cue-token"'`)
    .all();
  assert.equal(newMatch.length, 1);
  assert.equal(newMatch[0].id, 'gotchas/new');
});

test('routeContext surfaces active Project Lessons for the requested project without duplicating Top Pointers', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-lessons-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { vaultDir, cacheDir } = makeVault(tmp, [
    { slug: 'billing-worker', summary: 'Billing worker' },
    { slug: 'other', summary: 'Other app' },
  ]);

  writeNote(
    vaultDir,
    'projects/billing-worker.md',
    {
      id: 'projects/billing-worker',
      kind: 'project',
      title: 'Billing Worker',
      projects: ['billing-worker'],
      tags: ['docker'],
      status: 'active',
      summary: 'Background billing worker on a single host.',
    },
    '## Invariants\n- Keep state volume.\n'
  );
  writeNote(
    vaultDir,
    'gotchas/billing-compose.md',
    {
      id: 'gotchas/billing-compose',
      kind: 'gotcha',
      title: 'Billing Compose Rollback',
      projects: ['billing-worker'],
      tags: ['docker'],
      status: 'active',
      summary: 'Persist image in .env.',
      cue: 'docker compose image rollback reverts billing tag',
      evidence: 'deploy log c2414a2',
    },
    '## Invariants\n- Persist image tag.\n'
  );
  writeNote(vaultDir, 'gotchas/billing-stale.md', {
    id: 'gotchas/billing-stale',
    kind: 'gotcha',
    title: 'Archived Lesson',
    projects: ['billing-worker'],
    tags: [],
    status: 'archived',
    summary: 'Old.',
    cue: 'docker compose image rollback old behavior',
    evidence: 'old log',
  });
  writeNote(vaultDir, 'gotchas/other-project.md', {
    id: 'gotchas/other-project',
    kind: 'gotcha',
    title: 'Other Lesson',
    projects: ['other'],
    tags: [],
    status: 'active',
    summary: 'Other.',
    cue: 'docker compose image rollback other app',
    evidence: 'other log',
  });

  syncIndex(vaultDir, cacheDir);
  const db = openIndex(cacheDir);
  t.after(() => db.close());
  const registry = loadRegistry(vaultDir);

  const route = routeContext(db, registry, { project: 'billing-worker', max_tokens: 800 });
  assert.equal(route.lessons.length, 1);
  assert.equal(route.lessons[0].uri, 'kb://gotchas/billing-compose');
  assert.equal(route.lessons[0].cue, 'docker compose image rollback reverts billing tag');
  assert.ok(route.pointers.every((p) => p.uri !== 'kb://gotchas/billing-compose'));
  assert.match(route.text, /## Project Lessons/);
  assert.match(route.text, /kb:\/\/gotchas\/billing-compose/);
  assert.match(route.text, /Billing Compose Rollback/);
  assert.match(route.text, /docker compose image rollback reverts billing tag/);
  const lessonsSection = route.text.split('## Project Lessons')[1] || '';
  assert.ok(!lessonsSection.includes('billing-stale'));
  assert.ok(!lessonsSection.includes('other-project'));
  assert.ok(route.tokens <= 800);

  const routeOther = routeContext(db, registry, { project: 'other', max_tokens: 800 });
  assert.equal(routeOther.lessons.length, 1);
  assert.equal(routeOther.lessons[0].uri, 'kb://gotchas/other-project');
});

test('runProbe evaluates search, route, and exec variants with metrics, winner recommendation, and missed-task suggestions', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-probe-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { vaultDir, cacheDir } = makeVault(tmp, [
    { slug: 'billing-worker', summary: 'Billing worker' },
    { slug: 'orders-api', summary: 'Order intake API' },
  ]);

  writeNote(vaultDir, 'projects/orders-api.md', {
    id: 'projects/orders-api',
    kind: 'project',
    title: 'Orders API',
    projects: ['orders-api'],
    tags: ['api', 'postgres'],
    status: 'active',
    summary: 'Order intake and fulfilment API running on Docker Compose.',
  });
  writeNote(vaultDir, 'projects/billing-worker.md', {
    id: 'projects/billing-worker',
    kind: 'project',
    title: 'Billing Worker',
    projects: ['billing-worker'],
    tags: ['billing'],
    status: 'active',
    summary: 'Asynchronous billing worker.',
  });
  writeNote(vaultDir, 'gotchas/compose-rollback.md', {
    id: 'gotchas/compose-rollback',
    kind: 'gotcha',
    title: 'Compose Image Rollback',
    projects: ['billing-worker'],
    tags: ['docker', 'compose'],
    status: 'active',
    summary: 'Persist BILLING_IMAGE in .env after deploy.',
    cue: 'docker compose image rollback after deploy',
    evidence: 'deploy log: rollback to billing-worker:rollback',
  });

  syncIndex(vaultDir, cacheDir);
  const db = openIndex(cacheDir);
  t.after(() => db.close());
  const registry = loadRegistry(vaultDir);

  const spec = {
    name: 'unit-probe',
    tasks: [
      {
        id: 'task-1',
        project: 'billing-worker',
        query: 'docker compose image rollback',
        expected_uris: ['kb://gotchas/compose-rollback'],
        expected_cues: ['compose'],
      },
      {
        id: 'task-2',
        project: 'orders-api',
        query: 'order intake fulfilment api',
        expected_uris: ['kb://projects/orders-api'],
        expected_cues: [],
      },
      {
        id: 'task-3',
        project: 'orders-api',
        query: 'unicorn deployment',
        expected_uris: ['kb://gotchas/unicorn-missing'],
        expected_cues: ['unicorn'],
      },
    ],
    variants: [
      { name: 'baseline-fts', mode: 'search', hybrid: false, limit: 5, max_tokens: 600 },
      { name: 'search-capsule', mode: 'search', limit: 5, max_tokens: 600, read_format: 'capsule' },
      { name: 'route-capsule', mode: 'route', max_tokens: 450 },
      { name: 'project-filter-only', mode: 'search', kind: 'project', limit: 5, max_tokens: 600 },
    ],
  };

  const result = runProbe(spec, { vaultDir, cacheDir, db, registry });
  assert.equal(result.name, 'unit-probe');
  assert.equal(result.tasks_total, 3);
  assert.equal(result.variants.length, 4);

  const baseline = result.variants.find((v) => v.name === 'baseline-fts');
  assert.equal(baseline.metrics.tasks_total, 3);
  assert.equal(baseline.metrics.uri_recall, Number(((1 + 1 + 0) / 3).toFixed(4)));
  assert.equal(baseline.metrics.mrr, Number(((1 + 1 + 0) / 3).toFixed(4)));
  assert.equal(baseline.metrics.cue_hit_rate, 0.5);
  assert.ok(baseline.metrics.avg_tokens > 0);
  assert.ok(baseline.metrics.avg_ms >= 0);
  assert.equal(baseline.metrics.pass_rate, 1);
  assert.equal(baseline.tasks[0].matched_cues[0], 'compose');

  const capsuleVariant = result.variants.find((v) => v.name === 'search-capsule');
  assert.ok(capsuleVariant.metrics.avg_tokens >= baseline.metrics.avg_tokens);

  const routeVariant = result.variants.find((v) => v.name === 'route-capsule');
  assert.equal(routeVariant.mode, 'route');
  assert.equal(routeVariant.tasks[0].missed_uris.length, 0);
  assert.equal(routeVariant.tasks[0].matched_cues[0], 'compose');
  assert.ok(routeVariant.metrics.avg_tokens > 0);

  const filtered = result.variants.find((v) => v.name === 'project-filter-only');
  assert.equal(filtered.tasks[0].missed_uris.length, 1);

  assert.ok(result.recommendation.winner);
  assert.equal(result.recommendation.ranking.length, 4);
  assert.ok(result.recommendation.missed_tasks.some((m) => m.task_id === 'task-3'));
  const task3Miss = result.recommendation.missed_tasks.find((m) => m.task_id === 'task-3');
  assert.ok(task3Miss.missed_uris.includes('kb://gotchas/unicorn-missing'));
  assert.ok(task3Miss.missed_cues.includes('unicorn'));
  assert.ok(task3Miss.suggestions.some((s) => /cue/i.test(s)));
  assert.ok(task3Miss.suggestions.some((s) => /gotcha/i.test(s)));

  // exec mode: passing vs failing command, placeholder rendering, regex check and pass_rate
  const execSpec = {
    name: 'exec-probe',
    tasks: [
      {
        id: 'task-1',
        project: 'billing-worker',
        query: 'docker compose image rollback',
        expected_uris: ['kb://gotchas/compose-rollback'],
        expected_cues: ['compose'],
      },
    ],
    variants: [
      {
        name: 'exec-ok',
        mode: 'exec',
        command: `node -e "console.log('kb://gotchas/compose-rollback compose {{task_id}} {{project}}')"`,
        expect_regex: 'compose-rollback compose task-1 billing-worker',
        timeout_ms: 10000,
      },
      {
        name: 'exec-fail',
        mode: 'exec',
        command: `node -e "console.log('nope'); process.exit(1)"`,
        expect_regex: 'compose-rollback',
        timeout_ms: 10000,
      },
    ],
  };
  const execRes = runProbe(execSpec, { vaultDir, cacheDir, db, registry });
  const okVariant = execRes.variants.find((v) => v.name === 'exec-ok');
  assert.equal(okVariant.metrics.pass_rate, 1);
  assert.equal(okVariant.metrics.uri_recall, 1);
  assert.equal(okVariant.metrics.mrr, 1);
  assert.equal(okVariant.metrics.cue_hit_rate, 1);
  assert.ok(okVariant.metrics.avg_tokens > 0);
  const failVariant = execRes.variants.find((v) => v.name === 'exec-fail');
  assert.equal(failVariant.metrics.pass_rate, 0);
  assert.equal(execRes.recommendation.winner, 'exec-ok');
  assert.equal(execRes.recommendation.missed_tasks.length, 0);

  const defaultSpec = createDefaultProbeSpec(registry);
  assert.equal(defaultSpec.tasks.length, 2);
  assert.ok(defaultSpec.variants.some((v) => v.mode === 'search'));
  assert.ok(defaultSpec.variants.some((v) => v.mode === 'route'));
});

test('kb probe CLI supports --init, --spec with Markdown/--json, default self-probe, and gotcha triad capture flags', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-probe-cli-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { vaultDir, cacheDir } = makeVault(tmp, [{ slug: 'orders-api', summary: 'Order intake API' }]);
  const cbmDir = path.join(tmp, 'cbm');
  fs.mkdirSync(cbmDir, { recursive: true });
  writeNote(vaultDir, 'projects/orders-api.md', {
    id: 'projects/orders-api',
    kind: 'project',
    title: 'Orders API',
    projects: ['orders-api'],
    tags: ['api'],
    status: 'active',
    summary: 'Order intake and fulfilment API.',
  });
  writeNote(vaultDir, 'gotchas/rollback.md', {
    id: 'gotchas/rollback',
    kind: 'gotcha',
    title: 'Compose Rollback',
    projects: ['orders-api'],
    tags: ['docker'],
    status: 'active',
    summary: 'Persist image tag.',
    cue: 'docker compose image rollback after deploy',
    evidence: 'deploy log c2414a2',
  });

  const env = {
    ...process.env,
    KB_VAULT_DIR: vaultDir,
    KB_CACHE_DIR: cacheDir,
    CBM_CACHE_DIR: cbmDir,
  };

  // CLI capture with triad flags and lesson->summary fallback
  const capOut = JSON.parse(
    execFileSync(
      process.execPath,
      [
        BIN_PATH,
        'capture',
        '--kind',
        'gotcha',
        '--slug',
        'cli-triad',
        '--title',
        'CLI Triad',
        '--cue',
        'shell probe fails without cue',
        '--lesson',
        'Always pass cue, lesson, and evidence flags.',
        '--evidence',
        'kb capture --kind gotcha',
        '--projects',
        'orders-api',
        '--body',
        '## Invariants\n- Pass triad flags.\n',
        '--json',
      ],
      { encoding: 'utf8', env }
    )
  );
  assert.equal(capOut.ok, true);
  const capturedFile = fs.readFileSync(path.join(vaultDir, 'gotchas', 'cli-triad.md'), 'utf8');
  assert.match(capturedFile, /cue: shell probe fails without cue/);
  assert.match(capturedFile, /evidence: kb capture --kind gotcha/);
  assert.match(capturedFile, /summary: "Always pass cue, lesson, and evidence flags\."/);

  const initPath = path.join(tmp, 'probe-spec.json');
  const initOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'probe', '--init', initPath, '--json'], { encoding: 'utf8', env })
  );
  assert.equal(initOut.ok, true);
  assert.ok(fs.existsSync(initPath));
  const initSpec = JSON.parse(fs.readFileSync(initPath, 'utf8'));
  assert.equal(initSpec.name, 'kb-retrieval-probe');
  assert.equal(initSpec.tasks.length, 1);
  assert.equal(initSpec.tasks[0].project, 'orders-api');

  const specPath = path.join(tmp, 'custom-spec.json');
  fs.writeFileSync(
    specPath,
    JSON.stringify({
      name: 'cli-probe',
      tasks: [
        {
          id: 'task-1',
          project: 'orders-api',
          query: 'docker compose image rollback',
          expected_uris: ['kb://gotchas/rollback'],
          expected_cues: ['compose'],
        },
      ],
      variants: [
        { name: 'baseline-fts', mode: 'search', hybrid: false, limit: 5, max_tokens: 600 },
        { name: 'route-capsule', mode: 'route', max_tokens: 450 },
      ],
    }),
    'utf8'
  );

  const probeJson = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'probe', '--spec', specPath, '--json'], { encoding: 'utf8', env })
  );
  assert.equal(probeJson.name, 'cli-probe');
  assert.equal(probeJson.variants.length, 2);
  assert.equal(probeJson.recommendation.winner, 'baseline-fts');
  assert.equal(probeJson.variants[0].metrics.uri_recall, 1);

  const probeMd = execFileSync(process.execPath, [BIN_PATH, 'probe', '--spec', specPath], { encoding: 'utf8', env });
  assert.match(probeMd, /\| Variant \| Mode \| URI Recall \|/);
  assert.match(probeMd, /baseline-fts/);
  assert.match(probeMd, /Recommended: \*\*baseline-fts\*\*/);

  const selfProbe = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'probe', '--json'], { encoding: 'utf8', env })
  );
  assert.equal(selfProbe.name, 'kb-retrieval-probe');
  assert.ok(selfProbe.variants.length >= 2);
});
