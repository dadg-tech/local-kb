import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expandHome } from './config.mjs';
import { globToRegExp } from './registry.mjs';
import { matchGlob as matchV1, validateRule } from './path-v1.mjs';

const headCache = new Map();
const diffCache = new Map();

export function clearGitCache() {
  headCache.clear();
  diffCache.clear();
}

function runGit(rootPath, args, timeoutMs = 2000) {
  return execFileSync('git', ['-C', rootPath, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).replace(/\n$/, '');
}

export function getRepoHead(rootPath, { ttlMs = 5000 } = {}) {
  if (!rootPath) return { missing: true };
  const resolved = path.resolve(expandHome(rootPath));
  const now = Date.now();
  const cached = headCache.get(resolved);
  if (cached && now - cached.ts < ttlMs) {
    return cached.value;
  }

  let value;
  try {
    if (!fs.existsSync(resolved) || !fs.existsSync(path.join(resolved, '.git'))) {
      value = { missing: true, root_path: resolved };
    } else {
      const logOut = runGit(resolved, ['log', '-1', '--format=%H%n%h%n%cI']);
      const [sha = '', shortSha = '', committedAt = ''] = logOut.split('\n');
      let branch = '';
      try {
        branch = runGit(resolved, ['rev-parse', '--abbrev-ref', 'HEAD']);
      } catch {
        branch = 'HEAD';
      }
      value = {
        missing: false,
        root_path: resolved,
        sha,
        shortSha: shortSha || sha.slice(0, 8),
        committedAt,
        branch,
      };
    }
  } catch {
    // Repo exists with .git but possibly empty (no commits yet) or unreadable
    const exists = fs.existsSync(resolved) && fs.existsSync(path.join(resolved, '.git'));
    value = exists
      ? { missing: false, empty: true, root_path: resolved, sha: '', shortSha: '', committedAt: '', branch: '' }
      : { missing: true, root_path: resolved };
  }

  headCache.set(resolved, { ts: now, value });
  return value;
}

export function matchGlob(filePath, pattern) {
  if (!filePath || !pattern) return false;
  const normFile = String(filePath).replace(/\\/g, '/').replace(/^\.\//, '');
  let normPat = String(pattern).replace(/\\/g, '/').replace(/^\.\//, '');

  if (normPat.endsWith('/')) {
    normPat = `${normPat}**`;
  }
  if (normFile === normPat) return true;

  // Pattern with no slash like "*.md" matches basename or root file
  if (!normPat.includes('/')) {
    const baseRe = globToRegExp(normPat);
    if (baseRe.test(normFile) || baseRe.test(path.posix.basename(normFile))) {
      return true;
    }
    return false;
  }

  const re = globToRegExp(normPat);
  if (re.test(normFile)) return true;

  // Handle dir/** matching direct children as well
  if (normPat.endsWith('/**')) {
    const prefix = normPat.slice(0, -3);
    if (normFile === prefix || normFile.startsWith(prefix + '/')) return true;
  }
  return false;
}

function getDiffSince(rootPath, verifiedSha, headSha, ttlMs = 5000) {
  const cacheKey = `${rootPath}|${verifiedSha}|${headSha}`;
  const now = Date.now();
  const cached = diffCache.get(cacheKey);
  if (cached && now - cached.ts < ttlMs) {
    return cached.value;
  }

  let value;
  try {
    if (!/^[0-9a-f]{4,64}$/i.test(verifiedSha)) throw new Error('Invalid commit');
    const commit = runGit(rootPath, ['rev-parse', '--verify', '--end-of-options', verifiedSha + '^{commit}']);
    const range = commit + '..' + headSha;
    const commitsBehind = Number(runGit(rootPath, ['rev-list', '--count', range, '--']));
    const diffOut = runGit(rootPath, ['diff', '--no-renames', '--name-only', '-z', range, '--']);
    const changedFiles = diffOut.split('\0').filter(Boolean);
    value = { ok: true, commitsBehind, changedFiles };
  } catch {
    value = { ok: false, commitsBehind: 0, changedFiles: [], unknownCommit: true };
  }

  diffCache.set(cacheKey, { ts: now, value });
  return value;
}

export function buildRepoHeadsMap(registry, { ttlMs = 5000 } = {}) {
  const map = {};
  for (const proj of registry?.projects || []) {
    if (!proj.slug) continue;
    const head = getRepoHead(proj.root_path, { ttlMs });
    map[proj.slug] = {
      ...head,
      slug: proj.slug,
      root_path: proj.root_path ? path.resolve(expandHome(proj.root_path)) : '',
    };
  }
  return map;
}

export function computeFreshness(docMeta, repoHeads = {}, { ttlMs = 5000, pathRules = process.env.KB_PATH_RULES ?? 'legacy' } = {}) {
  const verifiedCommits = docMeta?.verified_commits || {};
  const watchedPaths = docMeta?.watched_paths || {};
  const entries = Object.entries(verifiedCommits).filter(([, sha]) => Boolean(sha));

  if (entries.length === 0) {
    return {
      status: 'unverified',
      details: [],
      label: 'unverified',
    };
  }

  const details = [];
  let hasDrifted = false;
  let hasMissing = false;

  for (const [projectSlug, verifiedShaRaw] of entries) {
    const verifiedSha = String(verifiedShaRaw).trim();
    const repo = repoHeads[projectSlug];

    if (!repo || repo.missing || !repo.sha) {
      hasMissing = true;
      details.push({
        project: projectSlug,
        status: 'missing_repo',
        verified: verifiedSha.slice(0, 8),
      });
      continue;
    }

    const headSha = repo.sha;
    const headShort = repo.shortSha || headSha.slice(0, 8);
    const verifiedShort = verifiedSha.slice(0, 8);

    const patterns = Array.isArray(watchedPaths[projectSlug]) ? watchedPaths[projectSlug] : [];
    const error = pathRules === 'v1' ? patterns.map(validateRule).find(Boolean)
      : pathRules === 'legacy' ? null : 'unsupported_version';
    if (error) {
      hasDrifted = true;
      details.push({ project: projectSlug, status: 'drifted', error, touched: [] });
      continue;
    }
    if (headSha === verifiedSha || (repo.shortSha === verifiedSha && headSha.startsWith(verifiedSha))) {
      details.push({
        project: projectSlug,
        status: 'fresh',
        head: headShort,
        verified: verifiedShort,
      });
      continue;
    }

    const diff = getDiffSince(repo.root_path, verifiedSha, headSha, ttlMs);
    if (!diff.ok) {
      hasDrifted = true;
      details.push({
        project: projectSlug,
        status: 'drifted',
        commits_behind: null,
        touched: [],
        unknown_commit: true,
        verified: verifiedShort,
        head: headShort,
      });
      continue;
    }

    if (patterns.length > 0) {
      const touched = diff.changedFiles.filter((file) =>
        patterns.some((pat) => (pathRules === 'v1' ? matchV1 : matchGlob)(file, pat))
      );
      if (touched.length > 0) {
        hasDrifted = true;
        details.push({
          project: projectSlug,
          status: 'drifted',
          commits_behind: diff.commitsBehind,
          touched,
          head: headShort,
          verified: verifiedShort,
        });
      } else {
        details.push({
          project: projectSlug,
          status: 'fresh',
          head: headShort,
          verified: verifiedShort,
          head_moved_unrelated: diff.commitsBehind,
        });
      }
    } else if (diff.commitsBehind > 0 || diff.changedFiles.length > 0) {
      hasDrifted = true;
      details.push({
        project: projectSlug,
        status: 'drifted',
        commits_behind: diff.commitsBehind,
        touched: diff.changedFiles,
        head: headShort,
        verified: verifiedShort,
      });
    } else {
      details.push({
        project: projectSlug,
        status: 'fresh',
        head: headShort,
        verified: verifiedShort,
      });
    }
  }

  const status = hasDrifted ? 'drifted' : hasMissing ? 'missing_repo' : 'fresh';
  const result = { status, details };
  result.label = formatFreshness(result);
  return result;
}

export function formatFreshness(result) {
  if (!result || result.status === 'unverified' || !result.details?.length) {
    return 'unverified';
  }

  const parts = result.details.map((d) => {
    if (d.status === 'missing_repo') {
      return `${d.project}:missing`;
    }
    if (d.status === 'drifted') {
      if (d.error) return `${d.project}:${d.error}`;
      if (d.unknown_commit) {
        return `${d.project}:unknown@${d.verified}`;
      }
      const behind = d.commits_behind != null ? `:+${d.commits_behind}` : '';
      if (d.touched && d.touched.length > 0) {
        const preview = d.touched.slice(0, 2).join(', ');
        const extra = d.touched.length > 2 ? ` +${d.touched.length - 2}` : '';
        return `${d.project}${behind}, touched: ${preview}${extra}`;
      }
      return `${d.project}${behind}`;
    }
    if (d.head_moved_unrelated && d.head_moved_unrelated > 0) {
      return `${d.project}@${d.head} (+${d.head_moved_unrelated} unrelated)`;
    }
    return `${d.project}@${d.head || d.verified}`;
  });

  return `${result.status} (${parts.join('; ')})`;
}
