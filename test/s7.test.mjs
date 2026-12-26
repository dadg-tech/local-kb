import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { federatedSearch } from '../src/federation.mjs';

test('same-slug repositories are isolated before search and revocation takes effect immediately', (t) => {
  const root = fs.mkdtempSync(tmpdir() + '/sources-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sources = ['one', 'two'].map((id) => {
    const vault = root + '/' + id,
      remote = 'https://example.org/' + id + '.git';
    fs.mkdirSync(vault + '/adr', { recursive: true });
    execFileSync('git', ['init', '-q', vault]);
    execFileSync('git', ['-C', vault, 'remote', 'add', 'origin', remote]);
    fs.writeFileSync(vault + '/registry.yaml', 'projects:\n  - slug: api\n    root_path: ' + vault + '\n');
    fs.writeFileSync(
      vault + '/adr/a.md',
      '---\nprojects: [api]\nsummary: common ' + id + '\n---\n# common ' + id,
    );
    return { id, vault, remote, type: 'team', allowed: true };
  });
  function run() {
    fs.writeFileSync(root + '/access.json', JSON.stringify(sources));
    return federatedSearch(root + '/access.json', root + '/cache', 'common');
  }
  assert.equal(run().length, 2);
  sources[1].allowed = false;
  assert.deepEqual(
    run().map((x) => x.source),
    ['one'],
  );
  sources[0].vault += '/missing';
  assert.deepEqual(run(), []);
});

import { extendedSearch, searchNotes } from '../src/search.mjs';
import { openIndex, syncIndex } from '../src/index.mjs';
test('adapters cannot introduce results or query an unspecified project', async (t) => {
  const root = fs.mkdtempSync(tmpdir() + '/ranking-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(root + '/adr');
  for (const id of ['a', 'b'])
    fs.writeFileSync(
      root + '/adr/' + id + '.md',
      '---\nprojects: [api]\nwatched_paths:\n  api: [' + id + '.js]\n---\n# Shared ' + id,
    );
  syncIndex(root, root + '/cache');
  const db = openIndex(root + '/cache');
  t.after(() => db.close());
  const registry = { projects: [{ slug: 'api', cbm_project: 'known' }] };
  const opts = { query: 'shared', project: 'api' };
  const base = searchNotes(db, registry, opts);
  let calls = 0;
  const graph = async () => {
    calls++;
    return [{ file: 'b.js' }];
  };
  await extendedSearch(db, registry, { query: 'shared' }, { graph });
  assert.equal(calls, 0);
  assert.equal((await extendedSearch(db, registry, opts, { graph })).results[0].uri, 'kb://adr/b');
  assert.deepEqual(
    await extendedSearch(db, registry, opts, {
      graph: () => {
        throw Error();
      },
      rerank: () => [{ uri: 'private' }],
    }),
    base,
  );
  assert.deepEqual(
    (await extendedSearch(db, registry, opts, { rerank: (_, rows) => rows.reverse() })).results,
    base.results.slice().reverse(),
  );
});
