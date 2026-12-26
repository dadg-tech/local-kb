import { buildRepoHeadsMap } from './drift.mjs';
import { claimDiagnostics } from './claims.mjs';

export function importEvidence(db, registry, report) {
  const { project, head, base, findings } = report;
  const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  const repo = buildRepoHeadsMap(registry, { ttlMs: 0 })[project];
  if (
    report.schema !== 'finding/v1' ||
    report.status !== 'compared' ||
    !sha.test(head) ||
    !sha.test(base) ||
    !repo?.sha ||
    repo.sha !== head ||
    !Array.isArray(findings) ||
    findings.length > 10000
  )
    throw new Error('Untrusted project or revision');
  const claims = new Set();
  for (const f of findings) {
    const claim = f.claim_id ?? f.finding_id;
    if (
      f.project !== project ||
      typeof claim !== 'string' ||
      !/^[\w:.-]{1,160}$/.test(claim) ||
      !['valid', 'invalid', 'unknown', 'candidate'].includes(f.status)
    )
      throw new Error('Invalid finding');
    if (['new', 'unchanged'].includes(f.change) && f.status === 'invalid') claims.add(claim);
  }
  const insert = db.prepare('INSERT OR IGNORE INTO evidence VALUES (?,?,?)');
  for (const id of claims) insert.run(project, head, id);
  return claims.size;
}

export function warnings(db, heads) {
  const result = new Map();
  for (const row of db
    .prepare(
      'SELECT c.doc_id,e.project,e.head,d.verified_commits_json,d.projects_json FROM claims c JOIN evidence e ON c.claim_id=e.claim JOIN docs d ON d.id=c.doc_id',
    )
    .all()) {
    if (heads[row.project]?.sha !== row.head || !JSON.parse(row.projects_json).includes(row.project))
      continue;
    if (JSON.parse(row.verified_commits_json)[row.project] !== row.head)
      result.set(row.doc_id, 'invalid instruction');
  }
  for (const issue of claimDiagnostics(db)) for (const id of issue.notes) result.set(id, issue.code);
  return result;
}
