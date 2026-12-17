import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_EMBED_MODEL = 'Xenova/multilingual-e5-small';
export const DEFAULT_EMBED_DIMS = 384;

let cachedSqliteVec = null;
let cachedPipelinePromise = null;
let cachedPipelineModel = null;

async function loadSqliteVecModule() {
  if (cachedSqliteVec !== null) return cachedSqliteVec;
  try {
    cachedSqliteVec = await import('sqlite-vec');
  } catch {
    cachedSqliteVec = false;
  }
  return cachedSqliteVec;
}

export async function openVectorDb(cacheDir) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const dbPath = path.join(cacheDir, 'index.sqlite');
  const db = new DatabaseSync(dbPath, { allowExtension: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = OFF;
  `);

  const sqliteVec = await loadSqliteVecModule();
  let vecLoaded = false;
  if (sqliteVec && typeof sqliteVec.load === 'function') {
    sqliteVec.load(db);
    vecLoaded = true;
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS vec_docs USING vec0(
        doc_id TEXT PRIMARY KEY,
        embedding float[${DEFAULT_EMBED_DIMS}]
      );
      CREATE TABLE IF NOT EXISTS vec_meta (
        doc_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        dims INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  return { db, vecLoaded };
}

export function hasIndexedVectors(db) {
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM vec_meta`).get();
    return Number(row?.n || 0) > 0;
  } catch {
    return false;
  }
}

export async function getEmbeddingExtractor(cacheDir, model = DEFAULT_EMBED_MODEL) {
  if (cachedPipelinePromise && cachedPipelineModel === model) {
    return cachedPipelinePromise;
  }
  cachedPipelineModel = model;
  cachedPipelinePromise = (async () => {
    const { pipeline, env } = await import('@huggingface/transformers');
    const modelsDir = path.join(cacheDir, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    env.cacheDir = modelsDir;
    // Prefer local cached weights when already downloaded to avoid network latency
    const localModelDir = path.join(modelsDir, ...model.split('/'), 'onnx');
    const hasLocalOnnx =
      fs.existsSync(localModelDir) &&
      fs.readdirSync(localModelDir).some((f) => f.endsWith('.onnx'));
    if (hasLocalOnnx) {
      env.allowRemoteModels = false;
    }
    return pipeline('feature-extraction', model, { dtype: 'q8' });
  })();
  return cachedPipelinePromise;
}

export async function embedText(text, { cacheDir, model = DEFAULT_EMBED_MODEL, role = 'query' } = {}) {
  const extractor = await getEmbeddingExtractor(cacheDir, model);
  const prefixed = role === 'passage' ? `passage: ${text}` : `query: ${text}`;
  const out = await extractor(prefixed, { pooling: 'mean', normalize: true });
  return new Float32Array(out.data);
}

function buildPassageText(row) {
  const tags = JSON.parse(row.tags_json || '[]').join(', ');
  const projects = JSON.parse(row.projects_json || '[]').join(', ');
  const body = String(row.body || '').slice(0, 1800);
  return `${row.title}\nProjects: ${projects}\nTags: ${tags}\nSummary: ${row.summary || ''}\n${body}`;
}

export async function embedVault(cacheDir, { model = DEFAULT_EMBED_MODEL, force = false } = {}) {
  const t0 = Date.now();
  const { db, vecLoaded } = await openVectorDb(cacheDir);
  if (!vecLoaded) {
    db.close();
    return { ok: false, error: 'sqlite-vec extension could not be loaded' };
  }

  try {
    const docs = db
      .prepare(`SELECT id, title, projects_json, tags_json, summary, body, sha256 FROM docs ORDER BY id`)
      .all();
    const existingRows = db.prepare(`SELECT doc_id, model, sha256 FROM vec_meta`).all();
    const existingMap = new Map(existingRows.map((r) => [r.doc_id, r]));
    const docIds = new Set(docs.map((d) => d.id));

    let embedded = 0;
    let unchanged = 0;
    let deleted = 0;

    for (const old of existingRows) {
      if (!docIds.has(old.doc_id)) {
        db.prepare(`DELETE FROM vec_docs WHERE doc_id = ?`).run(old.doc_id);
        db.prepare(`DELETE FROM vec_meta WHERE doc_id = ?`).run(old.doc_id);
        deleted++;
      }
    }

    const nowIso = new Date().toISOString();
    const delVec = db.prepare(`DELETE FROM vec_docs WHERE doc_id = ?`);
    const insVec = db.prepare(`INSERT INTO vec_docs (doc_id, embedding) VALUES (?, ?)`);
    const insMeta = db.prepare(
      `INSERT OR REPLACE INTO vec_meta (doc_id, model, dims, sha256, updated_at) VALUES (?, ?, ?, ?, ?)`
    );

    for (const doc of docs) {
      const prev = existingMap.get(doc.id);
      if (!force && prev && prev.sha256 === doc.sha256 && prev.model === model) {
        unchanged++;
        continue;
      }
      const vec = await embedText(buildPassageText(doc), { cacheDir, model, role: 'passage' });
      const buf = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
      delVec.run(doc.id);
      insVec.run(doc.id, buf);
      insMeta.run(doc.id, model, vec.length, doc.sha256 || '', nowIso);
      embedded++;
    }

    return {
      ok: true,
      model,
      dims: DEFAULT_EMBED_DIMS,
      embedded,
      unchanged,
      deleted,
      total: docs.length,
      duration_ms: Date.now() - t0,
    };
  } finally {
    db.close();
  }
}

export async function queryVectorCandidates(cacheDir, query, { limit = 20, model = DEFAULT_EMBED_MODEL } = {}) {
  const { db, vecLoaded } = await openVectorDb(cacheDir);
  if (!vecLoaded) {
    db.close();
    return [];
  }
  try {
    if (!hasIndexedVectors(db)) return [];
    const totalRow = db.prepare(`SELECT COUNT(*) AS n FROM vec_meta`).get();
    const k = Math.min(Math.max(1, limit), Number(totalRow?.n || 0));
    if (k <= 0) return [];
    const vec = await embedText(query, { cacheDir, model, role: 'query' });
    const buf = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
    const rows = db
      .prepare(`SELECT doc_id, distance FROM vec_docs WHERE embedding MATCH ? AND k = ? ORDER BY distance`)
      .all(buf, k);
    return rows.map((r) => ({
      id: r.doc_id,
      distance: Number(r.distance),
      score: Number((1 / (1 + Math.max(0, Number(r.distance)))).toFixed(6)),
    }));
  } finally {
    db.close();
  }
}
