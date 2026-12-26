import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { getRepoHead } from './drift.mjs';
import { openIndex, syncIndex, indexSingleFile } from './index.mjs';
import { loadRegistry } from './registry.mjs';
import { parseNote } from './parser.mjs';
import { stringifyYaml } from './yaml.mjs';

function hash(text) {
  return createHash('sha256').update(text).digest('hex');
}

export function pin(raw, pins, project) {
  const newline = raw.includes('\r\n') ? '\r\n' : '\n';
  const header = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!header) throw new Error('Missing frontmatter');
  const block = stringifyYaml({ verified_commits: pins }).trimEnd().replaceAll('\n', newline);
  const key = /^verified_commits:[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/gm;
  const matches = [...header[1].matchAll(key)];
  if (matches.length > 1) throw new Error('Duplicate verified_commits');
  const next = matches.length ? header[1].replace(key, original => {
    let found = false;
    const edited = original.replace(/^([ \t]+)([\w.-]+)(:[ \t]*)(['"]?)[a-f0-9]{4,64}\4(?=[ \t]*(?:#.*)?$)/gim,
      (line, indent, name, separator, quote) => {
        if (name !== project) return line;
        found = true;
        return indent + name + separator + quote + pins[project] + quote;
      });
    if (found) return edited;
    if (original.includes('#')) throw new Error('Cannot safely rewrite commented revision map');
    return block;
  }) : header[1] + newline + block;
  const updated = raw.replace(header[1], () => next);
  const roundtrip = parseNote(updated).verified_commits;
  if (Object.keys(roundtrip).length !== Object.keys(pins).length ||
      Object.keys(pins).some(k => pins[k] !== roundtrip[k])) throw new Error('Cannot preserve revision map');
  return updated;
}

export function reviewNote({vaultDir, cacheDir}, uri, flags, apply) {
  const project = flags.project;
  if (!uri || typeof project !== 'string') throw new Error('Specify a note URI and --project');
  const repo = loadRegistry(vaultDir).projects.find(p => p.slug === project);
  if (!repo?.root_path) throw new Error('Unknown project');
  const db = openIndex(cacheDir);
  try {
    syncIndex(vaultDir, cacheDir, {db});
    const row = db.prepare('SELECT rel_path FROM docs WHERE id=?').get(uri.replace(/^kb:\/\//, ''));
    if (!row) throw new Error('Unknown note');
    const file = path.resolve(vaultDir, row.rel_path);
    if (!fs.realpathSync(file).startsWith(fs.realpathSync(vaultDir) + path.sep) || fs.lstatSync(file).isSymbolicLink()) {
      throw new Error('Invalid note path');
    }
    const raw = fs.readFileSync(file, 'utf8');
    const note = parseNote(raw, {relPath:row.rel_path});
    if (note.id !== uri.replace(/^kb:\/\//, '')) throw new Error('Note identity changed');
    if (!note.projects.includes(project) && !Object.hasOwn(note.verified_commits,project)) {
      throw new Error('Project is not linked to note');
    }
    const current = () => getRepoHead(repo.root_path, {ttlMs:0});
    const {sha:head, root_path:root} = current();
    if (!head) throw new Error('Unavailable project HEAD');
    const before = note.verified_commits[project];
    const review = { uri, project, before, head, hash:hash(raw), applied:false };
    if (!apply) {
      if (flags.diff && before && /^[a-f0-9]{4,64}$/i.test(before)) {
        try {
          const diff = execFileSync('git', ['-C',root,'diff','--no-color','--no-ext-diff','--no-textconv',
            '-U2',before + '..' + head,'--'], {encoding:'utf8',stdio:'pipe',maxBuffer:4*1024*1024});
          review.diff = diff.slice(0,4096);
          review.truncated = diff.length > 4096;
        } catch { review.diff_error = 'Diff unavailable or too large'; }
      }
      return review;
    }
    if (head !== flags['expected-head'] || review.hash !== flags['expected-hash']) {
      throw new Error('Stale review. Reconcile again.');
    }
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      const next = pin(raw, {...note.verified_commits, [project]:head}, project);
      fs.writeFileSync(tmp, next, {flag:'wx', mode:fs.statSync(file).mode & 0o777});
      if (current().sha !== head || hash(fs.readFileSync(file)) !== review.hash) throw new Error('Stale review');
      fs.renameSync(tmp,file);
    } finally { fs.rmSync(tmp,{force:true}); }
    indexSingleFile(db,vaultDir,row.rel_path);
    return { ...review, applied:true };
  } finally { db.close(); }
}
