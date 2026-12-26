import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { syncIndex, openIndex } from '../src/index.mjs';
import { searchNotes, routeContext } from '../src/search.mjs';
import { importEvidence } from '../src/context.mjs';

test('evidence gates both levels and replay cannot revive a verified warning', (t) => {
  const root = fs.mkdtempSync(tmpdir() + '/kb3-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const registry = { projects: [{ slug: 'api', root_path: process.cwd() }] };
  fs.mkdirSync(root + '/gotchas');
  const put = (pin) => {
    fs.writeFileSync(
      root + '/gotchas/demo.md',
      '---\nid: gotchas/demo\nkind: gotcha\nclaim_id: demo\nprojects: [api]\nwatched_paths:\n  api: [src/**]\nsummary: npm run broken\ncue: npm run broken\n' +
        pin +
        '---\n# Demo\nnpm run broken',
    );
    syncIndex(root, root + '/cache', { force: true });
  };
  put('');
  const db = openIndex(root + '/cache');
  t.after(() => db.close());
  const report = {
    schema: 'finding/v1',
    status: 'compared',
    head,
    base: head,
    project: 'api',
    findings: [{ project: 'api', claim_id: 'demo', status: 'invalid', change: 'new' }],
  };
  assert.throws(() => importEvidence(db, registry, { ...report, head: 'a'.repeat(40) }));
  importEvidence(db, registry, report);
  const opts = { project: 'api', files: ['src/a.js'] };
  for (const fn of [routeContext, searchNotes])
    assert.doesNotMatch(fn(db, registry, opts).text, /npm run broken/);
  assert.match(searchNotes(db, registry, opts).text, /invalid instruction/);
  put('verified_commits: {api: ' + head + '}\n');
  importEvidence(db, registry, report);
  assert.doesNotMatch(searchNotes(db, registry, opts).text, /invalid instruction/);
});
