import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gcCbmCache } from '../src/gc.mjs';
import { computeCbmProjectName } from '../src/registry.mjs';

function createCbmDb(filePath, projName, rootPath) {
  const db = new DatabaseSync(filePath);
  db.exec(`CREATE TABLE projects (name TEXT, indexed_at TEXT, root_path TEXT)`);
  db.prepare(`INSERT INTO projects (name, indexed_at, root_path) VALUES (?, ?, ?)`).run(
    projName,
    '2026-12-15T12:00:00Z',
    rootPath
  );
  db.close();
}

function createConfigDb(filePath, autoIndexValue = 'true') {
  const db = new DatabaseSync(filePath);
  db.exec(`CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT)`);
  db.prepare(`INSERT INTO config (key, value) VALUES ('auto_index', ?)`).run(autoIndexValue);
  db.close();
}

test('kb gc --cbm preserves _config.db and canonical DBs while deleting worktree/scratch/tmp DBs idempotently', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-gc-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const cbmDir = path.join(tmp, 'cbm-cache');
  fs.mkdirSync(cbmDir, { recursive: true });

  // Create real canonical repo + worktree
  const canonicalRepo = path.join(tmp, 'projects', 'orders-api');
  const worktreeRepo = path.join(tmp, 'worktrees', 'orders-api-feat');
  fs.mkdirSync(canonicalRepo, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['-C', canonicalRepo, 'init', '-b', 'main'], { env, stdio: 'pipe' });
  fs.writeFileSync(path.join(canonicalRepo, 'README.md'), '# orders-api\n');
  execFileSync('git', ['-C', canonicalRepo, 'add', '.'], { env, stdio: 'pipe' });
  execFileSync('git', ['-C', canonicalRepo, 'commit', '-m', 'init'], { env, stdio: 'pipe' });
  execFileSync('git', ['-C', canonicalRepo, 'worktree', 'add', '-b', 'feat', worktreeRepo], { env, stdio: 'pipe' });

  // 1. _config.db (MUST NEVER BE DELETED OR MODIFIED)
  const cfgPath = path.join(cbmDir, '_config.db');
  createConfigDb(cfgPath, 'true');
  const cfgBefore = fs.readFileSync(cfgPath);

  // 2. Canonical DB
  const canonicalCbmName = computeCbmProjectName(canonicalRepo);
  const canonicalDbPath = path.join(cbmDir, `${canonicalCbmName}.db`);
  createCbmDb(canonicalDbPath, canonicalCbmName, canonicalRepo);

  // 3. Junk DBs + sidecar -wal / -shm
  const wtDb = path.join(cbmDir, 'Users-test-worktrees-orders-api-feat.db');
  createCbmDb(wtDb, 'Users-test-worktrees-orders-api-feat', worktreeRepo);
  fs.writeFileSync(`${wtDb}-wal`, 'dummy-wal');
  fs.writeFileSync(`${wtDb}-shm`, 'dummy-shm');

  const scratchDb = path.join(cbmDir, 'Users-test-scratch-2026-12-15-abc.db');
  createCbmDb(scratchDb, 'Users-test-scratch-2026-12-15-abc', '/Users/test/scratch/2026-12-15-abc');

  const tmpDb = path.join(cbmDir, 'tmp-experiment.db');
  createCbmDb(tmpDb, 'tmp-experiment', '/tmp/experiment');

  // 4. Index belonging to another valid Git repo not registered in this vault.
  // GC must treat it as informational/skip and never delete it on --apply.
  // Keep it outside the OS temp dir so it is not classified as ephemeral tmp.
  const unregisteredRepo = fs.mkdtempSync(path.join(os.homedir(), '.local-kb-gc-other-'));
  t.after(() => fs.rmSync(unregisteredRepo, { recursive: true, force: true }));
  execFileSync('git', ['-C', unregisteredRepo, 'init', '-b', 'main'], { env, stdio: 'pipe' });
  fs.writeFileSync(path.join(unregisteredRepo, 'README.md'), '# other-repo\n');
  execFileSync('git', ['-C', unregisteredRepo, 'add', '.'], { env, stdio: 'pipe' });
  execFileSync('git', ['-C', unregisteredRepo, 'commit', '-m', 'init'], { env, stdio: 'pipe' });
  const otherRepoDb = path.join(cbmDir, 'Users-test-projects-other-repo.db');
  createCbmDb(otherRepoDb, 'Users-test-projects-other-repo', unregisteredRepo);

  const corruptedDb = path.join(cbmDir, 'broken-missing.db');
  fs.writeFileSync(corruptedDb, 'not-a-sqlite-db');

  const registry = {
    discovery: { roots: [], exclude_patterns: ['**/worktrees/**', '**/scratch/**'] },
    projects: [
      {
        slug: 'orders-api',
        name: 'Orders API',
        root_path: canonicalRepo,
        cbm_project: canonicalCbmName,
      },
      {
        slug: 'missing-proj',
        name: 'Missing Proj',
        root_path: '/nonexistent/missing-proj',
        cbm_project: 'nonexistent-missing-proj',
      },
    ],
  };

  // Dry run
  const dry = gcCbmCache(registry, { cbmCacheDir: cbmDir, apply: false });
  assert.equal(dry.config_exists, true);
  assert.equal(dry.auto_index, 'true');
  assert.equal(dry.kept.length, 1);
  assert.equal(dry.kept[0].project, 'orders-api');
  assert.equal(dry.junk.length, 4);
  assert.equal(dry.non_canonical.length, 1);
  assert.equal(dry.non_canonical[0].file, 'Users-test-projects-other-repo.db');
  assert.equal(dry.non_canonical[0].reason, 'non_canonical');
  assert.equal(dry.deleted.length, 0);
  assert.equal(dry.missing_canonical.length, 1);
  assert.equal(dry.missing_canonical[0].slug, 'missing-proj');

  const reasonByFile = Object.fromEntries(dry.junk.map((j) => [j.file, j.reason]));
  assert.equal(reasonByFile['Users-test-worktrees-orders-api-feat.db'], 'worktree');
  assert.equal(reasonByFile['Users-test-scratch-2026-12-15-abc.db'], 'scratch');
    assert.equal(reasonByFile['tmp-experiment.db'], 'tmp');
  assert.equal(reasonByFile['broken-missing.db'], 'missing_path');

  // Verify nothing deleted in dry-run
  assert.ok(fs.existsSync(wtDb));
  assert.ok(fs.existsSync(scratchDb));

  // Apply run
  const applied = gcCbmCache(registry, { cbmCacheDir: cbmDir, apply: true });
  assert.equal(applied.deleted.length, 4);
  assert.ok(applied.reclaimed_bytes > 0);
  assert.ok(fs.existsSync(cfgPath), '_config.db MUST NEVER be deleted');
  assert.deepEqual(fs.readFileSync(cfgPath), cfgBefore, '_config.db MUST NEVER be modified');
  assert.ok(fs.existsSync(canonicalDbPath), 'canonical DB MUST NEVER be deleted');
  assert.equal(fs.existsSync(wtDb), false);
  assert.equal(fs.existsSync(`${wtDb}-wal`), false);
  assert.equal(fs.existsSync(`${wtDb}-shm`), false);
  assert.equal(fs.existsSync(scratchDb), false);
    assert.equal(fs.existsSync(tmpDb), false);
  assert.equal(fs.existsSync(corruptedDb), false);
  assert.ok(fs.existsSync(otherRepoDb), 'active unregistered repo DB must NOT be deleted by default');

  // Idempotency check on second apply
  const second = gcCbmCache(registry, { cbmCacheDir: cbmDir, apply: true });
  assert.equal(second.kept.length, 1);
  assert.equal(second.junk.length, 0);
  assert.equal(second.non_canonical.length, 1);
  assert.equal(second.deleted.length, 0);
  assert.ok(fs.existsSync(cfgPath));
  assert.ok(fs.existsSync(canonicalDbPath));
  assert.ok(fs.existsSync(otherRepoDb));

  // Explicit opt-in deletes the non-canonical index
  const forced = gcCbmCache(registry, { cbmCacheDir: cbmDir, apply: true, includeNonCanonical: true });
  assert.equal(forced.non_canonical.length, 0);
  assert.equal(forced.deleted.length, 1);
  assert.equal(fs.existsSync(otherRepoDb), false);
});
