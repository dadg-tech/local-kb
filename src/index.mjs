import { claimDiagnostics } from './claims.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expandHome } from './config.mjs';
import { buildRepoHeadsMap, computeFreshness, getRepoHead } from './drift.mjs';
import { NOTE_DIRS, parseNote } from './parser.mjs';
import { discoverCanonicalRepos, loadRegistry } from './registry.mjs';

const SCHEMA_VERSION = '2';

export function openIndex(cacheDir) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const dbPath = path.join(cacheDir, 'index.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = OFF;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS docs (
      id TEXT PRIMARY KEY,
      rel_path TEXT,
      abs_path TEXT,
      kind TEXT,
      title TEXT,
      projects_json TEXT,
      tags_json TEXT,
      status TEXT,
      summary TEXT,
      cue TEXT DEFAULT '',
      evidence TEXT DEFAULT '',
      verified_commits_json TEXT,
      verified_at TEXT,
      watched_paths_json TEXT,
      links_json TEXT,
      body TEXT,
      mtime_ms INTEGER,
      sha256 TEXT
    );

    CREATE TABLE IF NOT EXISTS usage_events (id TEXT PRIMARY KEY, at INTEGER, kind TEXT, target TEXT);
    CREATE TABLE IF NOT EXISTS evidence (
      project TEXT, head TEXT, claim TEXT, PRIMARY KEY(project,head,claim)
    );
    CREATE TABLE IF NOT EXISTS claims (
      doc_id TEXT PRIMARY KEY, claim_id TEXT, scope TEXT, owner TEXT, supersedes_json TEXT
    );

    CREATE TABLE IF NOT EXISTS sections (
      doc_id TEXT,
      anchor TEXT,
      heading TEXT,
      level INTEGER,
      body TEXT,
      PRIMARY KEY (doc_id, anchor)
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
      id UNINDEXED,
      title,
      cue,
      tags,
      summary,
      body,
      tokenize="unicode61 remove_diacritics 2"
    );

    CREATE TABLE IF NOT EXISTS repo_state (
      slug TEXT PRIMARY KEY,
      root_path TEXT,
      head_sha TEXT,
      head_short TEXT,
      branch TEXT,
      synced_at TEXT
    );

    CREATE TABLE IF NOT EXISTS vectors (
      doc_id TEXT PRIMARY KEY,
      model TEXT,
      dims INTEGER,
      vec BLOB
    );
  `);

  migrateSchema(db);
  db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`).run(SCHEMA_VERSION);
  return db;
}

function safeJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function migrateSchema(db) {
  const docCols = new Set(db.prepare(`PRAGMA table_info(docs)`).all().map((c) => c.name));
  const missingCols = [];
  if (!docCols.has('cue')) missingCols.push(`ALTER TABLE docs ADD COLUMN cue TEXT DEFAULT ''`);
  if (!docCols.has('evidence')) missingCols.push(`ALTER TABLE docs ADD COLUMN evidence TEXT DEFAULT ''`);

  const versionRow = db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get();
  const existingVersion = versionRow ? String(versionRow.value) : null;
  const needsFtsRebuild = existingVersion !== SCHEMA_VERSION;

  if (missingCols.length === 0 && !needsFtsRebuild) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const sql of missingCols) {
      db.exec(sql);
    }
    if (needsFtsRebuild) {
      db.exec(`DROP TABLE IF EXISTS docs_fts`);
      db.exec(`
        CREATE VIRTUAL TABLE docs_fts USING fts5(
          id UNINDEXED,
          title,
          cue,
          tags,
          summary,
          body,
          tokenize="unicode61 remove_diacritics 2"
        )
      `);
      const rows = db.prepare(`SELECT id, title, tags_json, projects_json, summary, body, cue FROM docs`).all();
      const insertFts = db.prepare(`
        INSERT INTO docs_fts (id, title, cue, tags, summary, body)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const row of rows) {
        const tags = safeJsonArray(row.tags_json).concat(safeJsonArray(row.projects_json)).join(' ');
        insertFts.run(row.id, row.title || '', row.cue || '', tags, row.summary || '', row.body || '');
      }
      db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`).run(SCHEMA_VERSION);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getMeta(db, key) {
  const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key);
  return row ? row.value : null;
}

export function setMeta(db, key, value) {
  db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`).run(key, String(value));
}

export function scanVaultFiles(vaultDir) {
  const files = [];
  if (!vaultDir || !fs.existsSync(vaultDir)) return files;

  for (const dirName of NOTE_DIRS) {
    const dirPath = path.join(vaultDir, dirName);
    if (!fs.existsSync(dirPath)) continue;

    function walk(curDir) {
      let entries;
      try {
        entries = fs.readdirSync(curDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(curDir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          const stat = fs.statSync(full);
          const relPath = path.relative(vaultDir, full).replace(/\\/g, '/');
          files.push({
            relPath,
            absPath: full,
            mtimeMs: Math.trunc(stat.mtimeMs),
          });
        }
      }
    }

    walk(dirPath);
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function deleteDocById(db, id) {
  db.prepare('DELETE FROM claims WHERE doc_id = ?').run(id);
  db.prepare(`DELETE FROM docs WHERE id = ?`).run(id);
  db.prepare(`DELETE FROM sections WHERE doc_id = ?`).run(id);
  db.prepare(`DELETE FROM docs_fts WHERE id = ?`).run(id);
  db.prepare(`DELETE FROM vectors WHERE doc_id = ?`).run(id);
}

export function upsertParsedDoc(db, doc, { mtimeMs, hash }) {
  // Remove any previous row that had the same rel_path under a different id
  const existingByPath = db.prepare(`SELECT id FROM docs WHERE rel_path = ?`).get(doc.rel_path);
  if (existingByPath && existingByPath.id !== doc.id) {
    deleteDocById(db, existingByPath.id);
  }

  db.prepare(`
    INSERT OR REPLACE INTO docs (
      id, rel_path, abs_path, kind, title,
      projects_json, tags_json, status, summary,
      cue, evidence,
      verified_commits_json, verified_at, watched_paths_json,
      links_json, body, mtime_ms, sha256
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    doc.id,
    doc.rel_path,
    doc.abs_path,
    doc.kind,
    doc.title,
    JSON.stringify(doc.projects),
    JSON.stringify(doc.tags),
    doc.status,
    doc.summary,
    doc.cue || '',
    doc.evidence || '',
    JSON.stringify(doc.verified_commits),
    doc.verified_at,
    JSON.stringify(doc.watched_paths),
    JSON.stringify(doc.links),
    doc.body,
    mtimeMs,
    hash
  );

  db.prepare(`DELETE FROM sections WHERE doc_id = ?`).run(doc.id);
  db.prepare('INSERT OR REPLACE INTO claims VALUES (?, ?, ?, ?, ?)').run(
    doc.id, doc.claim_id ?? '', doc.scope ?? '', doc.owner ?? '', JSON.stringify(doc.supersedes ?? [])
  );
  const insertSec = db.prepare(`
    INSERT OR REPLACE INTO sections (doc_id, anchor, heading, level, body)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const sec of doc.sections || []) {
    insertSec.run(doc.id, sec.anchor, sec.heading, sec.level, sec.body);
  }

  db.prepare(`DELETE FROM docs_fts WHERE id = ?`).run(doc.id);
  db.prepare(`
    INSERT INTO docs_fts (id, title, cue, tags, summary, body)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    doc.id,
    doc.title,
    doc.cue || '',
    (doc.tags || []).concat(doc.projects || []).join(' '),
    doc.summary,
    doc.body
  );
}

export function indexSingleFile(db, vaultDir, relPath) {
  const absPath = path.resolve(vaultDir, relPath);
  const stat = fs.statSync(absPath);
  const raw = fs.readFileSync(absPath, 'utf8');
  const hash = sha256(raw);
  const doc = parseNote(raw, { relPath: relPath.replace(/\\/g, '/'), absPath });

  db.exec('BEGIN IMMEDIATE');
  try {
    upsertParsedDoc(db, doc, { mtimeMs: Math.trunc(stat.mtimeMs), hash });
    setMeta(db, 'last_checked_ms', String(Date.now()));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return doc;
}

export function generateCatalogMarkdown(db, registry, repoHeads) {
  const lines = [];
  lines.push(`# ${registry.vault_name || 'Knowledge Base'} — Catalog`);
  lines.push('');
  lines.push(`_Auto-generated by local-kb at ${new Date().toISOString()}_`);
  lines.push('');
  lines.push('## Projects');
  lines.push('');

  const docs = db.prepare(`SELECT * FROM docs ORDER BY kind, rel_path`).all();
  const projectDocs = new Map();
  for (const d of docs) {
    if (d.kind === 'project') {
      const projs = JSON.parse(d.projects_json || '[]');
      for (const p of projs) projectDocs.set(p, d);
      const basename = path.posix.basename(d.id);
      if (!projectDocs.has(basename)) projectDocs.set(basename, d);
    }
  }

  if (registry.projects.length === 0) {
    lines.push('_No projects registered in `registry.yaml`._');
  } else {
    for (const proj of registry.projects) {
      const head = repoHeads[proj.slug];
      const pdoc = projectDocs.get(proj.slug);
      let freshStr = 'unverified';
      if (pdoc) {
        const fresh = computeFreshness(
          {
            verified_commits: JSON.parse(pdoc.verified_commits_json || '{}'),
            watched_paths: JSON.parse(pdoc.watched_paths_json || '{}'),
          },
          repoHeads
        );
        freshStr = fresh.label;
      } else if (head && !head.missing && head.shortSha) {
        freshStr = `repo@${head.shortSha}`;
      } else if (head && head.missing) {
        freshStr = 'missing_repo';
      }
      const cbmPart = proj.cbm_project ? `cbm:\`${proj.cbm_project}\`` : '';
      const summaryPart = proj.summary || (pdoc ? pdoc.summary : '');
      lines.push(
        `- **${proj.slug}** (${proj.name}) — ${summaryPart || 'no summary'} | ${freshStr}${cbmPart ? ' | ' + cbmPart : ''}`
      );
    }
  }

  const byKind = {
    contract: docs.filter((d) => d.kind === 'contract'),
    adr: docs.filter((d) => d.kind === 'adr'),
    gotcha: docs.filter((d) => d.kind === 'gotcha'),
  };

  for (const [label, list] of [
    ['Contracts', byKind.contract],
    ['ADRs', byKind.adr],
    ['Gotchas', byKind.gotcha],
  ]) {
    if (list.length === 0) continue;
    lines.push('');
    lines.push(`## ${label}`);
    lines.push('');
    for (const d of list) {
      const fresh = computeFreshness(
        {
          verified_commits: JSON.parse(d.verified_commits_json || '{}'),
          watched_paths: JSON.parse(d.watched_paths_json || '{}'),
        },
        repoHeads
      );
      lines.push(`- \`kb://${d.id}\` — **${d.title}**: ${d.summary || ''} (${fresh.label})`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function writeCatalogAtomic(vaultDir, content) {
  const catalogPath = path.join(vaultDir, 'catalog.md');
  const tmpPath = path.join(vaultDir, `.catalog.md.tmp.${process.pid}.${Date.now()}`);
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, catalogPath);
  return catalogPath;
}

export function syncIndex(vaultDir, cacheDir, { writeCatalog = false, discover = false, force = false, db: existingDb = null } = {}) {
  const t0 = Date.now();
  const ownsDb = !existingDb;
  const db = existingDb || openIndex(cacheDir);

  try {
    const registry = loadRegistry(vaultDir);
    const files = scanVaultFiles(vaultDir);
    if (!getMeta(db, 'claims_indexed')) force = true;
    const existingRows = db.prepare(`SELECT id, rel_path, mtime_ms, sha256 FROM docs`).all();
    const byRelPath = new Map(existingRows.map((r) => [r.rel_path, r]));
    const currentRelPaths = new Set(files.map((f) => f.relPath));

    let indexed = 0;
    let unchanged = 0;
    let deleted = 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      // Remove deleted files
      for (const row of existingRows) {
        if (!currentRelPaths.has(row.rel_path)) {
          deleteDocById(db, row.id);
          deleted++;
        }
      }

      // Incrementally index changed or new files
      for (const file of files) {
        const prev = byRelPath.get(file.relPath);
        if (!force && prev && prev.mtime_ms === file.mtimeMs) {
          unchanged++;
          continue;
        }
        const raw = fs.readFileSync(file.absPath, 'utf8');
        const hash = sha256(raw);
        if (!force && prev && prev.sha256 === hash) {
          // Only mtime changed, update mtime_ms cheaply
          db.prepare(`UPDATE docs SET mtime_ms = ? WHERE id = ?`).run(file.mtimeMs, prev.id);
          unchanged++;
          continue;
        }
        const doc = parseNote(raw, { relPath: file.relPath, absPath: file.absPath });
        upsertParsedDoc(db, doc, { mtimeMs: file.mtimeMs, hash });
        indexed++;
      }

      // Sync repo_state from git rev-parse HEAD
      const nowIso = new Date().toISOString();
      const upsertRepo = db.prepare(`
        INSERT OR REPLACE INTO repo_state (slug, root_path, head_sha, head_short, branch, synced_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      const activeSlugs = new Set();
      for (const proj of registry.projects) {
        activeSlugs.add(proj.slug);
        const resolvedRoot = proj.root_path ? path.resolve(expandHome(proj.root_path)) : '';
        const head = getRepoHead(resolvedRoot, { ttlMs: force ? 0 : 2000 });
        upsertRepo.run(
          proj.slug,
          resolvedRoot,
          head.missing ? '' : head.sha || '',
          head.missing ? '' : head.shortSha || '',
          head.missing ? '' : head.branch || '',
          nowIso
        );
      }

      // Remove stale repo_state entries no longer in registry
      const storedRepos = db.prepare(`SELECT slug FROM repo_state`).all();
      for (const r of storedRepos) {
        if (!activeSlugs.has(r.slug)) {
          db.prepare(`DELETE FROM repo_state WHERE slug = ?`).run(r.slug);
        }
      }

      setMeta(db, 'claims_indexed', '1');
      setMeta(db, 'last_checked_ms', String(Date.now()));
      setMeta(db, 'last_synced_at', nowIso);
      setMeta(db, 'vault_dir', vaultDir);

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    const repoHeads = buildRepoHeadsMap(registry, { ttlMs: 5000 });
    const discovered = discover ? discoverCanonicalRepos(registry) : [];

    let catalogPath = null;
    if (writeCatalog) {
      const md = generateCatalogMarkdown(db, registry, repoHeads);
      catalogPath = writeCatalogAtomic(vaultDir, md);
    }

    const totalDocsRow = db.prepare(`SELECT COUNT(*) AS cnt FROM docs`).get();

    // Compute drift summary per doc
    const allDocs = db.prepare(`SELECT id, verified_commits_json, watched_paths_json FROM docs`).all();
    const driftedDocs = [];
    for (const d of allDocs) {
      const fresh = computeFreshness(
        {
          verified_commits: JSON.parse(d.verified_commits_json || '{}'),
          watched_paths: JSON.parse(d.watched_paths_json || '{}'),
        },
        repoHeads
      );
      if (fresh.status === 'drifted') {
        driftedDocs.push({ id: d.id, uri: `kb://${d.id}`, freshness: fresh.label });
      }
    }

    return {
      indexed,
      unchanged,
      deleted,
      total_docs: totalDocsRow.cnt,
      repos: registry.projects.map((p) => ({
        slug: p.slug,
        head_short: repoHeads[p.slug]?.shortSha || null,
        branch: repoHeads[p.slug]?.branch || null,
        missing: Boolean(repoHeads[p.slug]?.missing),
      })),
      claim_diagnostics: claimDiagnostics(db),
      drifted_docs: driftedDocs,
      discovered,
      catalog_written: catalogPath,
      duration_ms: Date.now() - t0,
    };
  } finally {
    if (ownsDb) db.close();
  }
}

export function ensureFreshIndex(vaultDir, cacheDir, { minSyncIntervalMs = 5000, db: existingDb = null } = {}) {
  const ownsDb = !existingDb;
  const db = existingDb || openIndex(cacheDir);
  try {
    const lastChecked = Number.parseInt(getMeta(db, 'last_checked_ms') || '0', 10);
    const lastVault = getMeta(db, 'vault_dir');
    const now = Date.now();
    if (lastVault === vaultDir && lastChecked > 0 && now - lastChecked < minSyncIntervalMs) {
      return { skipped: true, db: ownsDb ? null : db };
    }
    const result = syncIndex(vaultDir, cacheDir, { writeCatalog: false, discover: false, force: false, db });
    return { skipped: false, ...result };
  } finally {
    if (ownsDb) db.close();
  }
}
