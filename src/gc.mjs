import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expandHome } from './config.mjs';
import { isCanonicalRepo, safeRealpath } from './registry.mjs';

function inspectCbmConfig(cbmCacheDir) {
  const cfgPath = path.join(cbmCacheDir, '_config.db');
  if (!fs.existsSync(cfgPath)) {
    return { exists: false, auto_index: null };
  }
  let db;
  try {
    db = new DatabaseSync(cfgPath, { readOnly: true });
    const row = db.prepare(`SELECT value FROM config WHERE key = 'auto_index'`).get();
    return {
      exists: true,
      auto_index: row ? row.value : null,
    };
  } catch (err) {
    return { exists: true, auto_index: null, error: err.message };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

function readCbmDbMetadata(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare(`SELECT name, root_path FROM projects LIMIT 1`).get();
    if (!row) {
      return { ok: false, empty: true, name: '', root_path: '' };
    }
    return {
      ok: true,
      empty: false,
      name: String(row.name || ''),
      root_path: String(row.root_path || ''),
    };
  } catch (err) {
    return { ok: false, corrupted: true, error: err.message, name: '', root_path: '' };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }
}

function classifyJunkReason(fileName, rootPath) {
  const lowerFile = String(fileName || '').toLowerCase();
  const lowerRoot = String(rootPath || '').toLowerCase().replace(/\\/g, '/');

  if (
    lowerRoot.includes('/worktree/') ||
    lowerRoot.includes('/worktrees/') ||
    lowerRoot.includes('/.worktrees/') ||
    lowerFile.includes('worktree')
  ) {
    return 'worktree';
  }

  if (rootPath && fs.existsSync(rootPath)) {
    try {
      const dotGit = path.join(rootPath, '.git');
      if (fs.existsSync(dotGit) && !fs.lstatSync(dotGit).isDirectory()) {
        return 'worktree';
      }
    } catch {
      // ignore
    }
  }

  if (
    lowerRoot.includes('/scratch/') ||
    lowerRoot.includes('/.scratch/') ||
    lowerFile.includes('-scratch-') ||
    lowerFile.includes('.scratch-') ||
    lowerFile.startsWith('scratch-')
  ) {
    return 'scratch';
  }

  if (
    lowerRoot.startsWith('/tmp/') ||
    lowerRoot === '/tmp' ||
    lowerRoot.startsWith('/private/tmp/') ||
    lowerRoot.startsWith('/var/folders/') ||
    lowerFile.includes('-tmp-') ||
    lowerFile.startsWith('tmp-') ||
    lowerFile.startsWith('private-tmp-')
  ) {
    return 'tmp';
  }

  if (!rootPath || !fs.existsSync(rootPath)) {
    return 'missing_path';
  }

  return 'non_canonical';
}

function fileSizeSafe(p) {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

export function gcCbmCache(registry, { cbmCacheDir, apply = false, includeNonCanonical = false } = {}) {
  const result = {
    cbm_cache_dir: cbmCacheDir,
    apply: Boolean(apply),
    auto_index: null,
    config_exists: false,
    kept: [],
    junk: [],
    non_canonical: [],
    deleted: [],
    reclaimed_bytes: 0,
    missing_canonical: [],
  };

  if (!cbmCacheDir || !fs.existsSync(cbmCacheDir)) {
    result.missing_canonical = (registry?.projects || []).map((p) => ({
      slug: p.slug,
      cbm_project: p.cbm_project,
      root_path: p.root_path,
    }));
    return result;
  }

  const cfgInfo = inspectCbmConfig(cbmCacheDir);
  result.config_exists = cfgInfo.exists;
  result.auto_index = cfgInfo.auto_index;

  const excludePatterns = registry?.discovery?.exclude_patterns || [];
  const projects = registry?.projects || [];

  const canonicalByCbmName = new Map();
  const canonicalByRoot = new Map();

  for (const proj of projects) {
    if (proj.cbm_project) {
      canonicalByCbmName.set(proj.cbm_project, proj);
    }
    if (proj.root_path) {
      const rp = safeRealpath(expandHome(proj.root_path));
      if (rp) canonicalByRoot.set(rp, proj);
    }
  }

  const keptProjectSlugs = new Set();

  let entries;
  try {
    entries = fs.readdirSync(cbmCacheDir, { withFileTypes: true });
  } catch {
    entries = [];
  }

  const dbFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith('.db'))
    .map((e) => e.name)
    .sort();

  for (const fileName of dbFiles) {
    // STRICTLY skip _config.db — never classify as junk, never delete
    if (fileName === '_config.db') {
      continue;
    }

    const dbPath = path.join(cbmCacheDir, fileName);
    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    const totalBytes = fileSizeSafe(dbPath) + fileSizeSafe(walPath) + fileSizeSafe(shmPath);

    const meta = readCbmDbMetadata(dbPath);
    const baseName = fileName.slice(0, -3);
    const dbName = meta.name || baseName;
    const resolvedRoot = meta.root_path ? safeRealpath(meta.root_path) : null;

    let matchedProject = canonicalByCbmName.get(dbName) || canonicalByCbmName.get(baseName) || null;

    if (!matchedProject && resolvedRoot && canonicalByRoot.has(resolvedRoot)) {
      if (isCanonicalRepo(resolvedRoot, excludePatterns)) {
        matchedProject = canonicalByRoot.get(resolvedRoot);
      }
    }

    if (matchedProject) {
      keptProjectSlugs.add(matchedProject.slug);
      result.kept.push({
        file: fileName,
        path: dbPath,
        project: matchedProject.slug,
        cbm_name: dbName,
        root_path: meta.root_path || matchedProject.root_path,
        bytes: totalBytes,
      });
      continue;
    }

    const reason = classifyJunkReason(fileName, meta.root_path);

    // Preserve indexes that belong to a live Git repository merely because that
    // repo is not in this vault's registry; deleting them could lose real work.
    if (reason === 'non_canonical' && !includeNonCanonical) {
      result.non_canonical.push({
        file: fileName,
        path: dbPath,
        cbm_name: dbName,
        root_path: meta.root_path || '',
        reason,
        bytes: totalBytes,
      });
      continue;
    }

    const junkEntry = {
      file: fileName,
      path: dbPath,
      cbm_name: dbName,
      root_path: meta.root_path || '',
      reason,
      bytes: totalBytes,
    };
    result.junk.push(junkEntry);

    if (apply) {
      // Defensive invariant guard: never unlink _config.db
      if (path.basename(dbPath) === '_config.db') {
        continue;
      }
      const removedFiles = [];
      for (const candidate of [dbPath, walPath, shmPath]) {
        if (fs.existsSync(candidate)) {
          fs.unlinkSync(candidate);
          removedFiles.push(path.basename(candidate));
        }
      }
      result.deleted.push({
        ...junkEntry,
        removed_files: removedFiles,
      });
      result.reclaimed_bytes += totalBytes;
    }
  }

  for (const proj of projects) {
    if (!keptProjectSlugs.has(proj.slug)) {
      result.missing_canonical.push({
        slug: proj.slug,
        cbm_project: proj.cbm_project,
        root_path: proj.root_path,
      });
    }
  }

  return result;
}
