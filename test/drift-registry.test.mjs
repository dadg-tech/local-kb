import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearGitCache, computeFreshness, getRepoHead, matchGlob } from '../src/drift.mjs';
import { discoverCanonicalRepos, isCanonicalRepo, normalizeRemoteUrl } from '../src/registry.mjs';

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

test('isCanonicalRepo accepts canonical repo and strictly rejects git worktrees and excluded dirs', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-git-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const root = path.join(tmp, 'projects');
  const mainRepo = path.join(root, 'orders-api');
  const worktreeRepo = path.join(root, 'orders-api-wt');
  const scratchRepo = path.join(root, 'scratch', 'temp-repo');

  fs.mkdirSync(mainRepo, { recursive: true });
  fs.mkdirSync(scratchRepo, { recursive: true });

  git(mainRepo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(mainRepo, 'README.md'), '# orders-api\n');
  git(mainRepo, ['add', '.']);
  git(mainRepo, ['commit', '-m', 'init']);
  git(mainRepo, ['remote', 'add', 'origin', 'git@github.com:acme/orders-api.git']);

  // Create real git worktree (.git is a FILE inside orders-api-wt)
  git(mainRepo, ['worktree', 'add', '-b', 'feat-x', worktreeRepo]);

  // Create excluded repo under scratch/
  git(scratchRepo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(scratchRepo, 'a.txt'), 'a');
  git(scratchRepo, ['add', '.']);
  git(scratchRepo, ['commit', '-m', 'init']);

  const excludes = ['**/scratch/**'];
  assert.equal(isCanonicalRepo(mainRepo, excludes), true);
  assert.equal(isCanonicalRepo(worktreeRepo, excludes), false, 'worktree must be rejected');
  assert.equal(isCanonicalRepo(scratchRepo, excludes), false, 'excluded scratch dir must be rejected');

  // Also test discovery deduplication (same remote clone in another folder)
  const dupClone = path.join(root, 'orders-api-dup');
  fs.mkdirSync(dupClone, { recursive: true });
  git(dupClone, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(dupClone, 'README.md'), '# dup\n');
  git(dupClone, ['add', '.']);
  git(dupClone, ['commit', '-m', 'init']);
  git(dupClone, ['remote', 'add', 'origin', 'https://github.com/acme/orders-api.git']);

  const registry = {
    discovery: { roots: [root], exclude_patterns: excludes },
    projects: [],
  };
  const discovered = discoverCanonicalRepos(registry);
  // Only ONE canonical orders-api repo should be returned (worktree rejected, scratch rejected, duplicate clone deduped by remote)
  assert.equal(discovered.length, 1);
  assert.equal(normalizeRemoteUrl(discovered[0].remote), 'github.com/acme/orders-api');
});

test('Anti-Drift computeFreshness detects fresh, unrelated HEAD move, watched_paths drift, missing_repo, and unverified', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-drift-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = path.join(tmp, 'orders-api');
  fs.mkdirSync(path.join(repoDir, 'deploy'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

  git(repoDir, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repoDir, 'deploy', 'README.md'), 'v1\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const v = 1;\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'initial']);

  clearGitCache();
  const head1 = getRepoHead(repoDir, { ttlMs: 0 });
  assert.equal(head1.missing, false);
  assert.ok(head1.shortSha.length >= 7);

  // 1. Unverified note
  const unv = computeFreshness({ verified_commits: {} }, { 'orders-api': head1 });
  assert.equal(unv.status, 'unverified');
  assert.equal(unv.label, 'unverified');

  // 2. Missing repo
  const miss = computeFreshness(
    { verified_commits: { ghost: 'deadbeef' } },
    { ghost: { missing: true } }
  );
  assert.equal(miss.status, 'missing_repo');

  // 3. Fresh at HEAD
  const docMeta = {
    verified_commits: { 'orders-api': head1.shortSha },
    watched_paths: { 'orders-api': ['deploy/**', '*.md'] },
  };
  const freshExact = computeFreshness(docMeta, { 'orders-api': head1 });
  assert.equal(freshExact.status, 'fresh');
  assert.match(freshExact.label, new RegExp(`fresh \\(orders-api@${head1.shortSha}\\)`));

  // 4. Commit outside watched_paths -> still fresh with head_moved_unrelated: 1
  fs.writeFileSync(path.join(repoDir, 'src', 'app.ts'), 'export const v = 2;\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'unrelated src change']);

  clearGitCache();
  const head2 = getRepoHead(repoDir, { ttlMs: 0 });
  const freshUnrelated = computeFreshness(docMeta, { 'orders-api': head2 }, { ttlMs: 0 });
  assert.equal(freshUnrelated.status, 'fresh');
  assert.equal(freshUnrelated.details[0].head_moved_unrelated, 1);
  assert.match(freshUnrelated.label, /\+1 unrelated/);

  // 5. Commit touching watched_paths -> drifted with commits_behind=2 and touched file
  fs.writeFileSync(path.join(repoDir, 'deploy', 'README.md'), 'v2\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'update deploy readme']);

  clearGitCache();
  const head3 = getRepoHead(repoDir, { ttlMs: 0 });
  const drifted = computeFreshness(docMeta, { 'orders-api': head3 }, { ttlMs: 0 });
  assert.equal(drifted.status, 'drifted');
  assert.equal(drifted.details[0].commits_behind, 2);
  assert.deepEqual(drifted.details[0].touched, ['deploy/README.md']);
  assert.match(drifted.label, /drifted \(orders-api:\+2, touched: deploy\/README\.md\)/);

  // Glob helper sanity checks
  assert.equal(matchGlob('deploy/README.md', 'deploy/**'), true);
  assert.equal(matchGlob('docs/guide.md', '*.md'), true);
  assert.equal(matchGlob('src/app.ts', 'deploy/**'), false);
});
