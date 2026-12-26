import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openIndex, syncIndex } from '../src/index.mjs';
import { runCli } from '../src/cli.mjs';
import { parseNote } from '../src/parser.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'claims-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(dir+'/adr');
  return dir;
}

test('claim conflicts and replacement cycles survive a rebuild without editing old Markdown', t => {
  const dir = fixture(t);
  const note = (id, old='') => '---\nid: adr/'+id+'\nclaim_id: x\nscope: api\nowner: dev\nsupersedes: ['+old+']\n---\n'+id;
  const put = (id, old) => fs.writeFileSync(dir+'/adr/'+id+'.md',note(id,old));
  put('a'); put('b');
  fs.writeFileSync(dir+'/adr/plain.md','# old');
  for (const cache of [dir+'/one',dir+'/two']) {
    assert.equal(syncIndex(dir,cache).claim_diagnostics[0].code,'conflicting_claim');
    const db = openIndex(cache);
    assert.equal(db.prepare("SELECT count(*) AS n FROM claims WHERE claim_id='x' AND owner='dev'").get().n,2);
    db.close();
  }
  put('a','adr/b'); put('b','adr/a');
  assert.equal(syncIndex(dir,dir+'/one',{force:true}).claim_diagnostics[0].code,'replacement_cycle');
  assert.equal(fs.readFileSync(dir+'/adr/plain.md','utf8'),'# old');
});

test('review pins only one project and rejects stale note and HEAD', async t => {
  const dir = fixture(t);
  const git = (...args) => execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org',
    '-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{cwd:dir,encoding:'utf8'}).trim();
  git('init','-q');
  const commit = text => {
    fs.writeFileSync(dir+'/code',text);
    git('add','code'); git('commit','-qm','edit');
    return git('rev-parse','HEAD');
  };
  const base = commit('one');
  commit('z'.repeat(5000));
  fs.writeFileSync(dir+'/registry.yaml','projects:\n  - slug: app\n    root_path: '+dir+'\n');
  const file = dir+'/adr/x.md';
  const raw = '---\nid: adr/x\nprojects: [app, other]\nverified_commits:\n  app: '+base+'\n  other: deadbeef # unrelated review\n---\nbody\n';
  fs.writeFileSync(file,raw);
  async function run(review) {
    let output = '';
    const write = s => {output += s;};
    const code = await runCli([review ? 'verify':'reconcile','kb://adr/x','--vault',dir,'--cache',dir+'/cache',
      '--project','app','--diff',...(review ? ['--expected-head',review.head,'--expected-hash',review.hash]:[])],
      {stdout:{write},stderr:{write}});
    if (code) { assert.match(output,/Stale review/); return false; }
    return JSON.parse(output);
  }
  const first = await run();
  assert.equal(first.diff.length,4096);
  assert.equal(fs.readFileSync(file,'utf8'),raw);
  fs.appendFileSync(file,'edited\n');
  assert.equal(await run(first),false);
  const second = await run();
  const head = commit('new');
  assert.equal(await run(second),false);
  assert.equal((await run(await run())).applied,true);
  const saved = fs.readFileSync(file,'utf8');
  assert.deepEqual(parseNote(saved).verified_commits,{app:head,other:'deadbeef'});
  assert.ok(saved.includes('other: deadbeef # unrelated review'));
  assert.ok(saved.endsWith('edited\n'));
});
