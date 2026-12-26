import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { reviewNote, pin } from './reconcile.mjs';
import { openIndex, syncIndex } from './index.mjs';
import { parseNote } from './parser.mjs';

const digest = (s) => createHash('sha256').update(s).digest('hex');

export function proposal(paths, p, apply = false) {
  const fields = ['schema', 'uri', 'project', 'head', 'hash', 'expires', 'action', 'reason', 'value'];
  if (
    Object.keys(p).some((k) => !fields.includes(k)) ||
    fields.some((k) => typeof p[k] !== 'string') ||
    p.schema !== 'proposal/v1' ||
    !/^kb:\/\/[\w-]+\/[\w./-]+$/.test(p.uri) ||
    p.uri.includes('..') ||
    !['confirm', 'edit', 'replace', 'defer'].includes(p.action) ||
    !p.reason.trim() ||
    p.reason.length > 500 ||
    !(Date.parse(p.expires) > Date.now()) ||
    p.value.length > 64000
  )
    throw new Error('Invalid proposal');
  const check = () => {
    const current = reviewNote(paths, p.uri, { project: p.project }, false);
    if (current.head !== p.head || current.hash !== p.hash || Date.parse(p.expires) <= Date.now())
      throw new Error('Stale proposal');
  };
  check();
  const db = openIndex(paths.cacheDir);
  let file;
  try {
    const find = db.prepare('SELECT rel_path FROM docs WHERE id=?');
    file = path.join(paths.vaultDir, find.get(p.uri.slice(5)).rel_path);
    if (
      p.action === 'replace' &&
      (!p.value.startsWith('kb://') || p.value === p.uri || !find.get(p.value.slice(5)))
    )
      throw new Error('Invalid replacement');
  } finally {
    db.close();
  }
  const raw = fs.readFileSync(file, 'utf8');
  if (digest(raw) !== p.hash) throw new Error('Stale note');
  let next = raw;
  const header = raw.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/)?.[0];
  if (!header) throw new Error('Missing header');
  if (p.action === 'edit') {
    if (!p.value.trim()) throw new Error('Empty edit');
    next = header + (header.endsWith('\n') ? '' : '\n') + p.value;
  } else if (p.action === 'confirm') {
    next = pin(raw, { ...parseNote(raw).verified_commits, [p.project]: p.head }, p.project);
  } else {
    if (p.action === 'defer' && !(Date.parse(p.value) > Date.now())) throw new Error('Invalid date');
    const fields =
      p.action === 'replace'
        ? { status: 'superseded', replaced_by: p.value }
        : { review_after: new Date(p.value).toISOString() };
    let edited = header;
    for (const [key, value] of Object.entries(fields)) {
      const line = key + ': ' + JSON.stringify(value);
      edited = edited.includes('\n' + key + ':')
        ? edited
            .split('\n')
            .map((s) => (s.startsWith(key + ':') ? line : s))
            .join('\n')
        : edited.replace(/^---\r?\n/, () => '---\n' + line + '\n');
    }
    next = edited + raw.slice(header.length);
  }
  if (next === raw) throw new Error('No change');
  const decision = {
    at: new Date().toISOString(),
    author: process.env.KB_REVIEW_AUTHOR || 'unknown',
    uri: p.uri,
    action: p.action,
    reason: p.reason,
    head: p.head,
    project: p.project,
    hash: p.hash,
    after: digest(next),
  };
  if (!apply) return { applied: false, before: raw, after: next, decision };
  const tmp = file + '.' + randomUUID() + '.tmp';
  const receipt = file + '.' + p.hash + '.decision.json';
  fs.writeFileSync(receipt, JSON.stringify(decision) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    fs.writeFileSync(tmp, next, { flag: 'wx', mode: fs.statSync(file).mode & 0o777 });
    check();
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.unlinkSync(receipt);
    throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  syncIndex(paths.vaultDir, paths.cacheDir, { force: true });
  return { applied: true, decision };
}
