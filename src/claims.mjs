export function claimDiagnostics(db) {
  const rows = db.prepare('SELECT * FROM claims JOIN docs ON docs.id=claims.doc_id ORDER BY doc_id').all();
  const edges = new Map();
  const active = new Map();
  for (const row of rows) {
    edges.set(row.doc_id, JSON.parse(row.supersedes_json).map(id => id.replace(/^kb:\/\//, '')));
    if (!row.claim_id || row.status !== 'active') continue;
    const key = JSON.stringify([row.claim_id, row.scope]);
    if (!active.has(key)) active.set(key, []);
    active.get(key).push(row.doc_id);
  }
  const issues = [];
  const visiting = new Set();
  const visited = new Set();
  const replaced = new Set();
  function visit(id) {
    if (visiting.has(id)) {
      const chain = [...visiting];
      issues.push({ code: 'replacement_cycle', notes: chain.slice(chain.indexOf(id)) });
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const old of edges.get(id) ?? []) visit(old);
    visiting.delete(id);
    visited.add(id);
  }
  for (const row of rows) {
    visit(row.doc_id);
    if (row.status === 'active') for (const old of edges.get(row.doc_id)) replaced.add(old);
  }
  for (const group of active.values()) {
    const notes = group.filter(id => !replaced.has(id));
    if (notes.length > 1) issues.push({ code: 'conflicting_claim', notes });
  }
  return issues;
}
