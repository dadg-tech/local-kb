import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compareRules, matchGlob, validateRule } from '../src/path-v1.mjs';

import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { computeFreshness, getRepoHead, matchGlob as legacyMatch } from '../src/drift.mjs';

const fixture = JSON.parse(readFileSync(new URL('../src/path-v1.json', import.meta.url)));
test('v1 source matches the pinned release', () => {
  const source = readFileSync(new URL('../src/path-v1.mjs', import.meta.url));
  assert.equal(createHash('sha256').update(source).digest('hex'), fixture.sha256);
  assert.equal(fixture.cases.slice(0, 8).filter(c => new Set(Object.values(c.legacy)).size > 1).length, 5);
});
for (const { pattern, file, legacy, v1 } of fixture.cases) {
  test(`${file} vs ${pattern} legacy=${JSON.stringify(legacy)} v1=${v1}`, () => {
    assert.equal(legacyMatch(file, pattern), legacy.kb);
    assert.equal(validateRule(pattern) ?? matchGlob(file, pattern), v1);
  });
}


test('compare legacy and v1 without writing', () => {
  assert.deepEqual(compareRules(['src/a.ts'], ['src/*.{ts,js}'], legacyMatch),
    [{ file: 'src/a.ts', pattern: 'src/*.{ts,js}', before: false, after: true }]);
});

test('freshness compares pinned trees including both sides of renames', t => {
  const dir = mkdtempSync(tmpdir() + '/kb-git-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.invalid',
    '-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  const odd = ' имя\nфайла ';
  writeFileSync(dir + '/old.ts', 'keep');
  writeFileSync(dir + '/' + odd, 'drop');
  git('add', '.');
  git('commit','-qm','one');
  const base = git('rev-parse','HEAD');
  git('mv','old.ts','new.ts');
  git('rm', odd);
  git('commit','-qm','two');
  const head = getRepoHead(dir);
  const check = (pattern, sha = base, repo = head, pathRules = 'legacy') => computeFreshness({
    verified_commits: { p: sha }, watched_paths: { p: [pattern] }
  }, { p: repo }, { ttlMs: 0, pathRules });
  git('mv','new.ts','later.ts');
  git('commit','-qm','three');
  for (const mode of ['true','false']) {
    git('config','diff.renames',mode);
    for (const name of ['old.ts','new.ts',odd]) assert.deepEqual(check(name).details[0].touched, [name]);
    assert.equal(check('later.ts').status, 'fresh');
  }
  assert.equal(check('*.{ts,js}').status, 'fresh');
  assert.equal(check('*.{ts,js}',base,head,'v1').status, 'drifted');
  assert.equal(check('[',head.sha,head,'v1').details[0].error,'invalid_pattern');
  assert.equal(check('no',head.sha + 'a').details[0].unknown_commit, true);
  git('clone','-q','--depth=1','file://' + dir,dir + '/shallow');
  assert.equal(check('no',base,getRepoHead(dir + '/shallow')).details[0].unknown_commit,true);
});
