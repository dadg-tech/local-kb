import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { getGitIdentity, normalizeRemoteUrl, loadRegistry } from './registry.mjs';
import { openIndex, syncIndex } from './index.mjs';
import { searchNotes } from './search.mjs';

export function federatedSearch(config, cache, query) {
  const sources = JSON.parse(readFileSync(config, 'utf8'));
  const results = [];
  const names = new Set();
  for (const { id, type, vault, remote, allowed } of sources) {
    if (allowed !== true || !['team', 'personal'].includes(type) || !/^[a-z0-9_-]+$/.test(id)) continue;
    if (names.has(id)) throw new Error('Ambiguous source identity');
    names.add(id);
    try {
      const key = normalizeRemoteUrl(remote);
      if (!key) continue;
      const root = realpathSync(vault);
      const registry = loadRegistry(root);
      const projects = registry.projects.filter(
        (p) => p.root_path && getGitIdentity(p.root_path).normalizedRemote === key,
      );
      if (projects.length !== 1) continue;
      const dir = join(
        cache,
        'sources',
        createHash('sha256')
          .update(JSON.stringify([id, key, root]))
          .digest('hex'),
      );
      syncIndex(root, dir);
      const db = openIndex(dir);
      try {
        const project = projects[0].slug;
        const found = searchNotes(db, { projects }, { query, project, limit: 10 });
        for (const row of found.results) {
          if (row.projects.length !== 1 || row.projects[0] !== project) continue;
          results.push({
            source: id,
            type,
            uri: row.uri,
            title: row.title,
            gist: row.gist,
            status: row.status,
            score: row.score,
          });
        }
      } finally {
        db.close();
      }
    } catch {
      continue;
    }
  }
  return results.sort((a, b) => b.score - a.score || a.source.localeCompare(b.source));
}
