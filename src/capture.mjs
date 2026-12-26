import fs from 'node:fs';
import path from 'node:path';
import { getRepoHead } from './drift.mjs';
import { indexSingleFile, openIndex } from './index.mjs';
import { lintNote } from './noprose.mjs';
import { KIND_TO_DIR, slugifyHeading } from './parser.mjs';
import { loadRegistry } from './registry.mjs';
import { parseFrontmatter, serializeFrontmatter } from './yaml.mjs';

const VALID_KINDS = new Set(['project', 'contract', 'adr', 'gotcha']);

function normalizeList(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
  return String(val)
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

export function captureNote(vaultDir, cacheDir, input = {}) {
  const kind = String(input.kind || '').trim().toLowerCase();
  if (!VALID_KINDS.has(kind)) {
    return {
      ok: false,
      rejected: true,
      errors: [
        {
          code: 'invalid_kind',
          message: `Invalid kind "${input.kind}". Must be one of: project, contract, adr, gotcha.`,
        },
      ],
      warnings: [],
    };
  }

  const title = String(input.title || '').trim();
  const cue = String(input.cue || '').trim();
  const lesson = String(input.lesson || '').trim();
  const evidence = String(input.evidence || '').trim();
  const rawSummary = String(input.summary || '').trim();
  const summary = rawSummary || lesson;
  const body = String(input.body || '').trim();

  if (!title) {
    return {
      ok: false,
      rejected: true,
      errors: [{ code: 'missing_title', message: 'Field `title` is required.' }],
      warnings: [],
    };
  }
  if (!body) {
    return {
      ok: false,
      rejected: true,
      errors: [{ code: 'missing_body', message: 'Field `body` is required.' }],
      warnings: [],
    };
  }

  const dirName = KIND_TO_DIR[kind];
  const rawSlug = input.slug ? String(input.slug).trim() : slugifyHeading(title);
  const slug = rawSlug.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'note';
  const id = `${dirName}/${slug}`;
  const relPath = `${id}.md`;
  const absPath = path.join(vaultDir, relPath);

  const projects = normalizeList(input.projects);
  const tags = normalizeList(input.tags);
  const supersedes = normalizeList(input.supersedes);
  const status = String(input.status || 'active').trim();
  const watched_paths =
    input.watched_paths && typeof input.watched_paths === 'object' && !Array.isArray(input.watched_paths)
      ? input.watched_paths
      : {};

  const db = openIndex(cacheDir);
  try {
    if (fs.existsSync(absPath) && !input.update && !input.force) {
      return {
        ok: false,
        rejected: true,
        errors: [
          {
            code: 'already_exists',
            message: `Note already exists at ${relPath}. Pass update=true to overwrite or choose a different slug.`,
          },
        ],
        warnings: [],
      };
    }

    const lint = lintNote(
      { id: input.update ? id : '', kind, title, summary, lesson, cue, evidence, body, projects, tags, supersedes },
      { db, requireExperienceTriad: true }
    );

    if (!lint.ok && !input.force) {
      return {
        ok: false,
        rejected: true,
        errors: lint.errors,
        warnings: lint.warnings,
      };
    }

    const registry = loadRegistry(vaultDir);
    const projectMap = new Map(registry.projects.map((p) => [p.slug, p]));
    const verified_commits = {};

    for (const slugItem of projects) {
      const proj = projectMap.get(slugItem);
      if (proj && proj.root_path) {
        const head = getRepoHead(proj.root_path, { ttlMs: 0 });
        if (!head.missing && head.shortSha) {
          verified_commits[slugItem] = head.shortSha;
        }
      }
    }

    const verified_at = new Date().toISOString();
    const frontmatter = {
      id,
      kind,
      title,
      projects,
      tags,
      status,
      summary,
      verified_commits,
      verified_at,
    };

    const previous = input.update && fs.existsSync(absPath)
      ? parseFrontmatter(fs.readFileSync(absPath, 'utf8')).data : {};
    for (const key of ['claim_id', 'scope', 'owner']) {
      const value = String(input[key] ?? previous[key] ?? '').trim();
      if (value) frontmatter[key] = value;
    }
    if (cue) {
      frontmatter.cue = cue;
    }
    if (evidence) {
      frontmatter.evidence = evidence;
    }
    if (Object.keys(watched_paths).length > 0) {
      frontmatter.watched_paths = watched_paths;
    }
    if (supersedes.length > 0) {
      frontmatter.supersedes = supersedes;
    }

    const markdown = serializeFrontmatter(frontmatter, body);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, markdown, 'utf8');
    fs.renameSync(tmpPath, absPath);

    indexSingleFile(db, vaultDir, relPath);

    return {
      ok: true,
      rejected: false,
      id,
      uri: `kb://${id}`,
      rel_path: relPath,
      abs_path: absPath,
      verified_commits,
      verified_at,
      warnings: lint.warnings,
      forced: Boolean(input.force && !lint.ok),
      lint_errors_bypassed: input.force ? lint.errors : [],
    };
  } finally {
    db.close();
  }
}
