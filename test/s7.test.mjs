import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {federatedSearch} from '../src/federation.mjs';

test('same-slug repositories are isolated before search and revocation takes effect immediately',t=>{
  const root=fs.mkdtempSync(tmpdir()+'/sources-');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const sources=['one','two'].map(id=>{
    const vault=root+'/'+id, remote='https://example.org/'+id+'.git';
    fs.mkdirSync(vault+'/adr',{recursive:true});
    execFileSync('git',['init','-q',vault]);
    execFileSync('git',['-C',vault,'remote','add','origin',remote]);
    fs.writeFileSync(vault+'/registry.yaml','projects:\n  - slug: api\n    root_path: '+vault+'\n');
    fs.writeFileSync(vault+'/adr/a.md','---\nprojects: [api]\nsummary: common '+id+'\n---\n# common '+id);
    return {id,vault,remote,type:'team',allowed:true};
  });
  function run(){
    fs.writeFileSync(root+'/access.json',JSON.stringify(sources));
    return federatedSearch(root+'/access.json',root+'/cache','common');
  }
  assert.equal(run().length,2);
  sources[1].allowed=false;
  assert.deepEqual(run().map(x=>x.source),['one']);
  sources[0].vault+='/missing';
  assert.deepEqual(run(),[]);
});
