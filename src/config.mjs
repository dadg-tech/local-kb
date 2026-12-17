import os from 'node:os';
import path from 'node:path';

export function expandHome(p) {
  if (!p || typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function getPaths(overrides = {}) {
  const home = os.homedir();
  const vaultDir = path.resolve(
    expandHome(overrides.vaultDir || process.env.KB_VAULT_DIR || path.join(home, 'kb-vault'))
  );
  const cacheDir = path.resolve(
    expandHome(overrides.cacheDir || process.env.KB_CACHE_DIR || path.join(home, '.cache', 'local-kb'))
  );
  const cbmCacheDir = path.resolve(
    expandHome(overrides.cbmCacheDir || process.env.CBM_CACHE_DIR || path.join(home, '.cache', 'codebase-memory-mcp'))
  );
  return {
    vaultDir,
    cacheDir,
    indexPath: path.join(cacheDir, 'index.sqlite'),
    cbmCacheDir,
  };
}
