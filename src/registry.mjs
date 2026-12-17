import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expandHome } from './config.mjs';
import { parseYaml, stringifyYaml } from './yaml.mjs';

export function safeRealpath(p) {
  if (!p) return null;
  try {
    return fs.realpathSync(path.resolve(expandHome(p)));
  } catch {
    return path.resolve(expandHome(p));
  }
}

export function globToRegExp(pattern) {
  const norm = pattern.replace(/\\/g, '/');
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
          continue;
        }
        re += '.*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i++;
      continue;
    }
    if (ch === '?') {
      re += '[^/]';
      i++;
      continue;
    }
    re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i++;
  }
  re += '$';
  return new RegExp(re);
}

export function matchesExcludePattern(dirPath, excludePatterns = []) {
  if (!excludePatterns || excludePatterns.length === 0) return false;
  const resolved = path.resolve(expandHome(dirPath)).replace(/\\/g, '/');
  const segments = resolved.split('/').filter(Boolean);

  for (const rawPattern of excludePatterns) {
    if (!rawPattern || typeof rawPattern !== 'string') continue;
    const expanded = expandHome(rawPattern).replace(/\\/g, '/');
    // Plain segment name (e.g. "node_modules", ".worktrees")
    if (!expanded.includes('/') && !expanded.includes('*') && !expanded.includes('?')) {
      if (segments.includes(expanded)) return true;
      continue;
    }
    // Full path glob or partial glob
    const fullRe = globToRegExp(expanded);
    if (fullRe.test(resolved)) return true;
    // Also match when pattern is relative/unanchored (e.g. "**/.worktrees/**" vs ".worktrees/*")
    if (!expanded.startsWith('/') && !expanded.startsWith('**/')) {
      const anchoredRe = globToRegExp(`**/${expanded}`);
      if (anchoredRe.test(resolved)) return true;
    }
    // If pattern ends with /**, also match the directory itself
    if (expanded.endsWith('/**')) {
      const base = expanded.slice(0, -3);
      if (globToRegExp(base).test(resolved)) return true;
      if (!base.startsWith('/') && !base.startsWith('**/')) {
        if (globToRegExp(`**/${base}`).test(resolved)) return true;
      }
    }
  }
  return false;
}

export function normalizeRemoteUrl(url) {
  if (!url || typeof url !== 'string') return '';
  let s = url.trim();
  if (!s) return '';
  // ssh://git@host:port/org/repo.git -> host/org/repo
  s = s.replace(/^ssh:\/\/(?:[^@]+@)?/, '');
  // https://user@host/org/repo.git -> host/org/repo
  s = s.replace(/^https?:\/\/(?:[^@]+@)?/, '');
  // git@host:org/repo.git -> host/org/repo
  s = s.replace(/^[^@]+@([^:/]+):/, '$1/');
  s = s.replace(/\.git$/i, '');
  s = s.replace(/\/+$/, '');
  return s.toLowerCase();
}

export function getGitIdentity(dirPath) {
  const resolved = path.resolve(expandHome(dirPath));
  let commonDir = null;
  let remote = '';
  try {
    const rawCommon = execFileSync('git', ['-C', resolved, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (rawCommon) {
      const absCommon = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(resolved, rawCommon);
      commonDir = safeRealpath(absCommon);
    }
  } catch {
    commonDir = null;
  }

  try {
    remote = execFileSync('git', ['-C', resolved, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    remote = '';
  }

  return {
    commonDir,
    remote,
    normalizedRemote: normalizeRemoteUrl(remote),
  };
}

export function isCanonicalRepo(dirPath, excludePatterns = []) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  const resolved = path.resolve(expandHome(dirPath));

  let dirStat;
  try {
    dirStat = fs.statSync(resolved);
  } catch {
    return false;
  }
  if (!dirStat.isDirectory()) return false;

  if (matchesExcludePattern(resolved, excludePatterns)) {
    return false;
  }

  const dotGit = path.join(resolved, '.git');
  let gitStat;
  try {
    gitStat = fs.lstatSync(dotGit);
  } catch {
    return false;
  }
  // Strictly reject git worktrees where .git is a regular file (or symlink to file)
  if (!gitStat.isDirectory()) return false;

  return true;
}

export function computeCbmProjectName(rootPath) {
  const resolved = path.resolve(expandHome(rootPath)).replace(/\\/g, '/');
  return resolved.replace(/^\/+/, '').replace(/\//g, '-');
}

function slugifyRepoName(name) {
  return String(name || 'repo')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'repo';
}

export function loadRegistry(vaultDir) {
  const registryPath = path.join(vaultDir, 'registry.yaml');
  if (!fs.existsSync(registryPath)) {
    return {
      version: 1,
      vault_name: path.basename(vaultDir),
      discovery: { roots: [], exclude_patterns: [] },
      projects: [],
      _path: registryPath,
      _missing: true,
    };
  }
  const raw = fs.readFileSync(registryPath, 'utf8');
  const parsed = parseYaml(raw) || {};
  const discovery = parsed.discovery || {};
  const projects = Array.isArray(parsed.projects)
    ? parsed.projects
        .filter((p) => p && typeof p === 'object' && p.slug)
        .map((p) => ({
          slug: String(p.slug),
          name: String(p.name || p.slug),
          root_path: String(p.root_path || ''),
          remote: String(p.remote || ''),
          cbm_project: String(p.cbm_project || (p.root_path ? computeCbmProjectName(p.root_path) : '')),
          summary: String(p.summary || ''),
          tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
        }))
    : [];

  return {
    version: parsed.version ?? 1,
    vault_name: String(parsed.vault_name || path.basename(vaultDir)),
    discovery: {
      roots: Array.isArray(discovery.roots) ? discovery.roots.map(String) : [],
      exclude_patterns: Array.isArray(discovery.exclude_patterns)
        ? discovery.exclude_patterns.map(String)
        : [],
    },
    projects,
    _path: registryPath,
    _missing: false,
  };
}

export function saveRegistry(vaultDir, registry) {
  const registryPath = path.join(vaultDir, 'registry.yaml');
  const clean = {
    version: registry.version ?? 1,
    vault_name: registry.vault_name || path.basename(vaultDir),
    discovery: {
      roots: registry.discovery?.roots || [],
      exclude_patterns: registry.discovery?.exclude_patterns || [],
    },
    projects: (registry.projects || []).map((p) => ({
      slug: p.slug,
      name: p.name || p.slug,
      root_path: p.root_path,
      remote: p.remote || '',
      cbm_project: p.cbm_project || (p.root_path ? computeCbmProjectName(p.root_path) : ''),
      summary: p.summary || '',
      tags: Array.isArray(p.tags) ? p.tags : [],
    })),
  };
  const tmpPath = `${registryPath}.tmp.${process.pid}.${Date.now()}`;
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.writeFileSync(tmpPath, stringifyYaml(clean), 'utf8');
  fs.renameSync(tmpPath, registryPath);
  return registryPath;
}

export function discoverCanonicalRepos(registry) {
  const roots = registry?.discovery?.roots || [];
  const excludePatterns = registry?.discovery?.exclude_patterns || [];

  const seenPaths = new Set();
  const seenCommonDirs = new Set();
  const seenRemotes = new Set();
  const seenSlugs = new Set();

  for (const proj of registry?.projects || []) {
    if (proj.slug) seenSlugs.add(proj.slug);
    if (proj.root_path) {
      const rp = safeRealpath(proj.root_path);
      if (rp) seenPaths.add(rp);
      if (fs.existsSync(path.resolve(expandHome(proj.root_path)))) {
        const id = getGitIdentity(proj.root_path);
        if (id.commonDir) seenCommonDirs.add(id.commonDir);
        if (id.normalizedRemote) seenRemotes.add(id.normalizedRemote);
      }
    }
    if (proj.remote) {
      const nr = normalizeRemoteUrl(proj.remote);
      if (nr) seenRemotes.add(nr);
    }
  }

  const discovered = [];
  const visitedDirs = new Set();

  function scanDir(dir, depth) {
    const resolved = path.resolve(expandHome(dir));
    const real = safeRealpath(resolved);
    if (!real || visitedDirs.has(real)) return;
    visitedDirs.add(real);

    if (matchesExcludePattern(resolved, excludePatterns)) return;

    if (isCanonicalRepo(resolved, excludePatterns)) {
      const id = getGitIdentity(resolved);
      if (seenPaths.has(real)) return;
      if (id.commonDir && seenCommonDirs.has(id.commonDir)) return;
      if (id.normalizedRemote && seenRemotes.has(id.normalizedRemote)) return;

      seenPaths.add(real);
      if (id.commonDir) seenCommonDirs.add(id.commonDir);
      if (id.normalizedRemote) seenRemotes.add(id.normalizedRemote);

      let baseSlug = slugifyRepoName(path.basename(resolved));
      let slug = baseSlug;
      let suffix = 2;
      while (seenSlugs.has(slug)) {
        slug = `${baseSlug}-${suffix++}`;
      }
      seenSlugs.add(slug);

      discovered.push({
        slug,
        name: path.basename(resolved),
        root_path: resolved,
        remote: id.remote || '',
        cbm_project: computeCbmProjectName(resolved),
        summary: '',
        tags: [],
      });
      // Do not descend into subdirectories of a git repo
      return;
    }

    if (depth >= 2) return;

    let entries;
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      scanDir(path.join(resolved, entry.name), depth + 1);
    }
  }

  for (const root of roots) {
    if (!root) continue;
    const resolvedRoot = path.resolve(expandHome(root));
    if (fs.existsSync(resolvedRoot)) {
      scanDir(resolvedRoot, 0);
    }
  }

  return discovered;
}
