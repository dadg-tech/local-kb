import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureNote } from '../src/capture.mjs';
import { openIndex } from '../src/index.mjs';
import { lintNote } from '../src/noprose.mjs';
import { loadRegistry, saveRegistry } from '../src/registry.mjs';
import { searchNotes } from '../src/search.mjs';

function initTempGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { env });
  fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n');
  execFileSync('git', ['-C', dir, 'add', '.'], { env });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { env });
  return execFileSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
}

test('/no-prose linter catches missing summary, long summary, code dumps, package.json scripts, type restatements, and excessive card length', () => {
  const missingSum = lintNote({ kind: 'gotcha', title: 'Test', summary: '', body: 'Short body.' });
  assert.equal(missingSum.ok, false);
  assert.ok(missingSum.errors.some((e) => e.code === 'missing_summary'));

  const longSum = lintNote({
    kind: 'gotcha',
    title: 'Test',
    summary: 'x'.repeat(245),
    body: 'Short body.',
  });
  assert.equal(longSum.ok, false);
  assert.ok(longSum.errors.some((e) => e.code === 'summary_too_long'));

  const longBlock = '```ts\n' + Array.from({ length: 15 }, (_, i) => `const x${i} = ${i};`).join('\n') + '\n```';
  const codeDump = lintNote({
    kind: 'gotcha',
    title: 'Code dump',
    summary: 'Crisp summary',
    body: `Intro text.\n\n${longBlock}`,
  });
  assert.equal(codeDump.ok, false);
  assert.ok(codeDump.errors.some((e) => e.code === 'code_dump_block'));
  assert.ok(codeDump.errors.some((e) => e.code === 'code_dump_ratio'));

  const pkgDump = lintNote({
    kind: 'project',
    title: 'Pkg scripts',
    summary: 'Crisp summary',
    body: 'Commands:\n"scripts": {\n  "dev": "vite",\n  "build": "vite build"\n}',
  });
  assert.equal(pkgDump.ok, false);
  assert.ok(pkgDump.errors.some((e) => e.code === 'package_json_dump'));

  const tsDump = lintNote({
    kind: 'contract',
    title: 'Payload',
    summary: 'Crisp summary',
    body: 'export interface UserPayload {\n  id: string;\n  email: string;\n}',
  });
  assert.equal(tsDump.ok, false);
  assert.ok(tsDump.errors.some((e) => e.code === 'type_restatement'));

  // Excessive length rejected for gotcha, allowed for adr
  const hugeBody = 'Concise operational note line.\n'.repeat(130);
  const longGotcha = lintNote({ kind: 'gotcha', title: 'Huge', summary: 'One line', body: hugeBody });
  assert.equal(longGotcha.ok, false);
  assert.ok(longGotcha.errors.some((e) => e.code === 'body_too_long'));

  const longAdr = lintNote({ kind: 'adr', title: 'Huge ADR', summary: 'One line', body: hugeBody });
  assert.equal(longAdr.ok, true);
});

test('kb_capture end-to-end: rejects noisy notes, pins real git HEAD, indexes atomically, and checks near-duplicates', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-capture-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const vaultDir = path.join(tmp, 'vault');
  const cacheDir = path.join(tmp, 'cache');
  const repoDir = path.join(tmp, 'repos', 'orders-api');
  const headShort = initTempGitRepo(repoDir);

  saveRegistry(vaultDir, {
    version: 1,
    vault_name: 'cap-vault',
    discovery: { roots: [], exclude_patterns: [] },
    projects: [
      {
        slug: 'orders-api',
        name: 'Orders API',
        root_path: repoDir,
        cbm_project: 'orders-api',
        summary: 'Orders API',
        tags: [],
      },
    ],
  });

  // 1. Noisy capture rejected without creating file
  const rejected = captureNote(vaultDir, cacheDir, {
    kind: 'gotcha',
    slug: 'noisy',
    title: 'Noisy Note',
    summary: 'Short summary',
    projects: ['orders-api'],
    body: '```ts\nexport interface Foo {\n  a: number;\n}\n```',
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.rejected, true);
  assert.equal(fs.existsSync(path.join(vaultDir, 'gotchas', 'noisy.md')), false);

  // 2. Clean capture succeeds, pins HEAD, and is immediately searchable
  const captured = captureNote(vaultDir, cacheDir, {
    kind: 'gotcha',
    slug: 'caddy-proxy-headers',
    title: 'Caddy Reverse Proxy Headers',
    summary: 'Preserve X-Forwarded-Proto behind Caddy or OAuth callbacks redirect to http.',
    cue: 'OAuth callback behind Caddy redirects to http instead of https',
    lesson: 'Preserve X-Forwarded-Proto behind Caddy or OAuth callbacks redirect to http.',
    evidence: 'Browser console: redirect_uri_mismatch http://app.example.test/auth/callback',
    projects: ['orders-api'],
    tags: ['caddy', 'oauth', 'proxy'],
    watched_paths: { 'orders-api': ['deploy/Caddyfile'] },
    body: '## Invariants\n- Always pass `X-Forwarded-Proto` from Caddy to the app server.\n\n## Code Pointers\n- `deploy/Caddyfile`\n',
  });
  assert.equal(captured.ok, true);
  assert.equal(captured.uri, 'kb://gotchas/caddy-proxy-headers');
  assert.equal(captured.verified_commits['orders-api'], headShort);
  assert.ok(fs.existsSync(captured.abs_path));

  const db = openIndex(cacheDir);
  t.after(() => db.close());
  const registry = loadRegistry(vaultDir);
  const found = searchNotes(db, registry, { query: 'Caddy OAuth headers' });
  assert.equal(found.results.length, 1);
  assert.equal(found.results[0].uri, 'kb://gotchas/caddy-proxy-headers');
  assert.match(found.results[0].freshness, new RegExp(`fresh \\(orders-api@${headShort}\\)`));

  // 3. Near-duplicate capture is rejected unless supersedes is set
  const dup = captureNote(vaultDir, cacheDir, {
    kind: 'gotcha',
    slug: 'caddy-proxy-headers-v2',
    title: 'Caddy Reverse Proxy Headers',
    summary: 'Preserve X-Forwarded-Proto behind Caddy or OAuth callbacks redirect to http.',
    cue: 'OAuth callback redirects to http behind Caddy',
    lesson: 'Preserve X-Forwarded-Proto behind Caddy.',
    evidence: 'git show caddy-proxy-headers:deploy/Caddyfile',
    projects: ['orders-api'],
    body: '## Invariants\n- Duplicate content.\n',
  });
  assert.equal(dup.ok, false);
  assert.ok(dup.errors.some((e) => e.code === 'near_duplicate'));

  const superseded = captureNote(vaultDir, cacheDir, {
    kind: 'gotcha',
    slug: 'caddy-proxy-headers-v2',
    title: 'Caddy Reverse Proxy Headers',
    summary: 'Updated Caddy proxy header guidance for v2.',
    cue: 'OAuth callback redirects to http behind Caddy',
    lesson: 'Updated Caddy proxy header guidance for v2.',
    evidence: 'commit c2414a2; deploy/Caddyfile:12',
    projects: ['orders-api'],
    supersedes: ['gotchas/caddy-proxy-headers'],
    body: '## Invariants\n- Updated rule.\n',
  });
  assert.equal(superseded.ok, true);
});
