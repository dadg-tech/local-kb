import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { reviewNote } from '../src/reconcile.mjs';
import { proposal } from '../src/review.mjs';
import { openIndex } from '../src/index.mjs';
import { metrics, record } from '../src/metrics.mjs';

test('anonymous events are idempotent and can be cleared', (t) => {
  const dir = fs.mkdtempSync(tmpdir() + '/events-');
  const db = openIndex(dir);
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.KB_METRICS = '1';
  try {
    for (const id of ['a', 'a', 'b']) record(db, 'read', 'kb://private/secret', id);
    assert.equal(metrics(db)[0].repeats, 1);
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM usage_events').all()), /secret/);
    assert.deepEqual(metrics(db, 0, true), []);
  } finally {
    delete process.env.KB_METRICS;
  }
});
for (const [action, value] of Object.entries({
  edit: 'Edited body',
  replace: 'kb://adr/b',
  defer: '2099-01-01',
  confirm: '',
})) {
  test('preview, apply and reject replay for ' + action, (t) => {
    const vaultDir = fs.mkdtempSync(tmpdir() + '/proposal-');
    t.after(() => fs.rmSync(vaultDir, { recursive: true, force: true }));
    const paths = { vaultDir, cacheDir: vaultDir + '/cache' };
    fs.mkdirSync(vaultDir + '/adr');
    fs.writeFileSync(
      vaultDir + '/registry.yaml',
      'projects:\n  - slug: demo\n    root_path: ' + process.cwd() + '\n',
    );
    for (const id of ['a', 'b'])
      fs.writeFileSync(
        vaultDir + '/adr/' + id + '.md',
        '---\nid: adr/' + id + '\nprojects: [demo]\n---\n# Note',
      );
    const uri = 'kb://adr/a',
      project = 'demo';
    const { hash, head } = reviewNote(paths, uri, { project }, false);
    const p = {
      schema: 'proposal/v1',
      uri,
      project,
      hash,
      head,
      reason: 'review',
      action,
      value,
      expires: '2099-01-01',
    };
    for (const bad of [{ path: '/tmp' }, { expires: '2020-01-01' }, { head: 'x' }, { uri: 'kb://adr/../b' }])
      assert.throws(() => proposal(paths, { ...p, ...bad }, true));
    const preview = proposal(paths, p);
    assert.equal(proposal(paths, p, true).applied, true);
    assert.equal(fs.readFileSync(vaultDir + '/adr/a.md', 'utf8'), preview.after);
    assert.throws(() => proposal(paths, p, true));
  });
}
