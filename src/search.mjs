import {warnings} from './context.mjs';
import {matchGlob,validateRule} from './path-v1.mjs';
import path from 'node:path';
import { enforceBudget, estimateTokens, packPointers } from './budget.mjs';
import { buildRepoHeadsMap, computeFreshness } from './drift.mjs';
import { extractCapsule, slugifyHeading, unicodeSlug } from './parser.mjs';

function isCyrillicWord(word) {
  return /[\u0400-\u04ff]/.test(word);
}

function ftsQuote(token) {
  return `"${String(token).replace(/"/g, '""')}"`;
}

export function extractQueryTokens(query) {
  if (!query || typeof query !== 'string') return [];
  const matches = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
  const seen = new Set();
  const tokens = [];
  for (const tok of matches) {
    if (tok.length === 0 || seen.has(tok)) continue;
    seen.add(tok);
    tokens.push(tok);
  }
  return tokens;
}

const BILINGUAL_ALIASES = [
  ['монитор', ['monitor', 'monitoring', 'health', 'alert']],
  ['печат', ['print', 'printing']],
  ['поддерж', ['support']],
  ['депло', ['deploy', 'release', 'compose']],
  ['ключ', ['key', 'token']],
  ['токен', ['token', 'secret']],
  ['секрет', ['secret', 'env']],
  ['переменн', ['env', 'environment']],
  ['контейнер', ['compose', 'docker', 'container']],
  ['бэкап', ['backup']],
  ['резервн', ['backup']],
  ['напоминан', ['reminder', 'reminders']],
  ['здоров', ['health', 'heartbeat']],
  ['пульс', ['heartbeat', 'poll']],
  ['архитектур', ['architecture', 'adr']],
  ['контракт', ['contract', 'boundary', 'boundaries']],
  ['грабл', ['gotcha']],
  ['впс', ['vps', 'selfhost']],
  ['окружен', ['env']],
  ['канал', ['channel']],
];

function expandBilingualAliases(tok) {
  const out = [];
  for (const [prefix, aliases] of BILINGUAL_ALIASES) {
    if (tok.startsWith(prefix)) {
      out.push(...aliases);
    }
  }
  return out;
}

function buildTokenClause(tok) {
  const variants = new Set();
  variants.add(ftsQuote(tok));
  if (tok.length >= 2) {
    variants.add(`${ftsQuote(tok)}*`);
  }
  // Inflectional stemming heuristic for Russian/Cyrillic case endings
  if (isCyrillicWord(tok)) {
    if (tok.length >= 5) {
      variants.add(`${ftsQuote(tok.slice(0, -1))}*`);
    }
    if (tok.length >= 7) {
      variants.add(`${ftsQuote(tok.slice(0, -2))}*`);
    }
    for (const alias of expandBilingualAliases(tok)) {
      variants.add(ftsQuote(alias));
      variants.add(`${ftsQuote(alias)}*`);
    }
  } else if (tok.length >= 5 && /(ing|eds|ies|ers|ion|es|s)$/.test(tok)) {
    const stem = tok.replace(/(ing|ies|ers|ion|ed|es|s)$/, '');
    if (stem.length >= 3) {
      variants.add(`${ftsQuote(stem)}*`);
    }
  }
  return `(${[...variants].join(' OR ')})`;
}

export function normalizeQueryForFts(query) {
  const tokens = extractQueryTokens(query);
  if (tokens.length === 0) {
    return { tokens: [], strictQuery: '', orQuery: '' };
  }
  const clauses = tokens.map(buildTokenClause);
  return {
    tokens,
    strictQuery: clauses.join(' AND '),
    orQuery: clauses.join(' OR '),
  };
}

/**
 * Pluggable VectorScorer interface (optional post-eval plugin):
 *   interface VectorScorer {
 *     score(query: string, candidates?: Array<{ id: string }>): Array<{ id: string, score: number }> | Promise<Array<{ id: string, score: number }>>
 *   }
 */
export function reciprocalRankFusion(lexicalHits, vectorHits, k = 60) {
  const scores = new Map();

  lexicalHits.forEach((hit, idx) => {
    const prev = scores.get(hit.id) || { id: hit.id, rrf: 0, lexicalRank: null, vectorRank: null, item: hit };
    prev.rrf += 1 / (k + idx + 1);
    prev.lexicalRank = idx + 1;
    prev.item = hit;
    scores.set(hit.id, prev);
  });

  vectorHits.forEach((hit, idx) => {
    const prev = scores.get(hit.id) || { id: hit.id, rrf: 0, lexicalRank: null, vectorRank: null, item: hit };
    prev.rrf += 1 / (k + idx + 1);
    prev.vectorRank = idx + 1;
    if (!prev.item) prev.item = hit;
    scores.set(hit.id, prev);
  });

  return [...scores.values()]
    .sort((a, b) => b.rrf - a.rrf)
    .map((entry) => ({
      id: entry.id,
      score: Number(entry.rrf.toFixed(6)),
      lexicalRank: entry.lexicalRank,
      vectorRank: entry.vectorRank,
      item: entry.item,
    }));
}

function hydrateDocRow(row) {
  return {
    id: row.id,
    rel_path: row.rel_path,
    abs_path: row.abs_path,
    kind: row.kind,
    title: row.title,
    projects: JSON.parse(row.projects_json || '[]'),
    tags: JSON.parse(row.tags_json || '[]'),
    status: row.status || 'active',
    summary: row.summary || '',
    cue: row.cue || '',
    evidence: row.evidence || '',
    verified_commits: JSON.parse(row.verified_commits_json || '{}'),
    verified_at: row.verified_at || '',
    watched_paths: JSON.parse(row.watched_paths_json || '{}'),
    links: JSON.parse(row.links_json || '[]'),
    body: row.body || '',
  };
}

function matchesMetadataFilters(doc, { project, kind, tags }) {
  if (kind && doc.kind !== String(kind).toLowerCase()) {
    return false;
  }
  if (project) {
    const want = String(project).toLowerCase();
    const docProjects = doc.projects.map((p) => p.toLowerCase());
    const idBase = path.posix.basename(doc.id).toLowerCase();
    if (!docProjects.includes(want) && !(doc.kind === 'project' && idBase === want)) {
      return false;
    }
  }
  if (tags && tags.length > 0) {
    const wantTags = (Array.isArray(tags) ? tags : String(tags).split(','))
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (wantTags.length > 0) {
      const docTags = new Set(doc.tags.map((t) => t.toLowerCase()));
      const hasAny = wantTags.some((t) => docTags.has(t));
      if (!hasAny) return false;
    }
  }
  return true;
}

function computeGist(doc) {
  if (doc.summary) return doc.summary.slice(0, 220);
  const firstLine = String(doc.body || '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#'));
  return (firstLine || '').slice(0, 220);
}

function runFtsQuery(db, ftsExpr, limit = 50) {
  if (!ftsExpr) return [];
  try {
    return db
      .prepare(
        `SELECT d.*, bm25(docs_fts, 0.0, 6.0, 5.5, 4.0, 3.0, 1.0) AS rank_score
         FROM docs_fts
         JOIN docs d ON d.id = docs_fts.id
         WHERE docs_fts MATCH ?
         ORDER BY rank_score ASC
         LIMIT ?`
      )
      .all(ftsExpr, limit);
  } catch {
    return [];
  }
}

function formatPointerLine(p) {
  const projs = p.projects.length ? `[${p.projects.join(',')}]` : '';
  const cuePart = p.cue ? ` | cue: ${p.cue}` : '';
  return `- ${p.uri} (${p.kind}${projs ? ' ' + projs : ''}) — ${p.title}: ${p.gist}${cuePart} | ${p.freshness} | score:${p.score}`;
}

export function searchNotes(
  db,
  registry,
  {
    query = '',
    project = '',
    kind = '',
    tags = [],
    limit = 10,
    max_tokens = 600,
    files = [], legacy = false, vectorScorer = null,
    repoHeads: providedRepoHeads = null,
  } = {}
) {
  const repoHeads = providedRepoHeads || buildRepoHeadsMap(registry);
  const normalizedTags = (Array.isArray(tags) ? tags : String(tags || '').split(','))
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  const norm = normalizeQueryForFts(query);

  let lexicalCandidates = [];
  if (norm.tokens.length > 0) {
    const fetchLimit = Math.max(limit * 4, 40);
    const metadataFilters = { project, kind, tags: normalizedTags };
    const strictRows = runFtsQuery(db, norm.strictQuery, fetchLimit);
    const strictIds = new Set(strictRows.map((r) => r.id));

    // Apply metadata filters before deciding whether the strict AND query
    // saturated the requested slice, so a strict hit in an excluded kind or
    // project cannot suppress OR-fallback matches that do pass the filters.
    const rows = [];
    for (const r of strictRows) {
      const doc = hydrateDocRow(r);
      if (!matchesMetadataFilters(doc, metadataFilters)) continue;
      rows.push({ row: r, doc, strictMatch: true });
    }

    if (norm.tokens.length > 1 && rows.length < limit) {
      const orRows = runFtsQuery(db, norm.orQuery, fetchLimit);
      for (const r of orRows) {
        if (strictIds.has(r.id)) continue;
        const doc = hydrateDocRow(r);
        if (!matchesMetadataFilters(doc, metadataFilters)) continue;
        rows.push({ row: r, doc, strictMatch: false });
      }
    }

    for (const { row, doc, strictMatch } of rows) {
      // SQLite bm25() returns negative scores where more negative = stronger match
      let score = Math.max(0.01, -Number(row.rank_score || 0));
      score *= strictMatch ? 1.35 : 0.75;

      // Small exact-match boosts for tags / projects / cue tokens
      const docProjectsLower = doc.projects.map((p) => p.toLowerCase());
      const docTagsLower = doc.tags.map((t) => t.toLowerCase());
      const cueTokens = extractQueryTokens(doc.cue);
      for (const tok of norm.tokens) {
        const expanded = [tok, ...expandBilingualAliases(tok)];
        if (expanded.some((t) => docProjectsLower.includes(t))) score += 1.5;
        if (expanded.some((t) => docTagsLower.includes(t))) score += 1.2;
        const cueMatched = expanded.some((v) =>
          cueTokens.some((ct) => ct === v || (v.length >= 3 && ct.startsWith(v)))
        );
        if (cueMatched) score += 1.4;
      }
      if (project && docProjectsLower.includes(project.toLowerCase())) {
        score += 0.5;
      }
      if (normalizedTags.length > 0) {
        const overlap = normalizedTags.filter((t) => docTagsLower.includes(t)).length;
        score += overlap * 0.5;
      }

      lexicalCandidates.push({ id: doc.id, doc, score: Number(score.toFixed(4)) });
    }
    lexicalCandidates.sort((a, b) => b.score - a.score);
  } else {
    // Metadata-only filter browse when query is empty
    const rows = db.prepare(`SELECT * FROM docs ORDER BY kind, id`).all();
    for (const row of rows) {
      const doc = hydrateDocRow(row);
      if (!matchesMetadataFilters(doc, { project, kind, tags: normalizedTags })) continue;
      lexicalCandidates.push({ id: doc.id, doc, score: 1.0 });
    }
  }

  // Optional pluggable VectorScorer fusion via RRF
  let ranked = lexicalCandidates;
  if (vectorScorer && typeof vectorScorer.score === 'function' && query) {
    const vectorHits = vectorScorer.score(query, lexicalCandidates.map((c) => ({ id: c.id }))) || [];
    if (Array.isArray(vectorHits) && vectorHits.length > 0) {
      const fused = reciprocalRankFusion(lexicalCandidates, vectorHits, 60);
      const byId = new Map(lexicalCandidates.map((c) => [c.id, c.doc]));
      const fusedRanked = [];
      for (const f of fused) {
        let doc = byId.get(f.id);
        if (!doc) {
          const row = db.prepare(`SELECT * FROM docs WHERE id = ?`).get(f.id);
          if (!row) continue;
          doc = hydrateDocRow(row);
          if (!matchesMetadataFilters(doc, { project, kind, tags: normalizedTags })) continue;
        }
        fusedRanked.push({ id: doc.id, doc, score: f.score });
      }
      ranked = fusedRanked;
    }
  }

  const issues = legacy ? new Map() : warnings(db, repoHeads);
  if (!legacy) {
    for (const item of ranked) {
      const paths = Object.entries(item.doc.watched_paths).filter(([p])=>!project || p === project).flatMap(([,v])=>v);
      item.matched = files.some(file => paths.some(pattern=>!validateRule(pattern) && matchGlob(file,pattern)));
    }
    if (files.length) ranked = ranked.filter(item=>item.matched);
    if (project || files.length) ranked.sort((a,b)=>Number(b.doc.kind==='contract')-Number(a.doc.kind==='contract') || b.score-a.score);
  }
  if (!legacy) ranked.sort((a,b)=>Number(issues.has(b.id))-Number(issues.has(a.id)));
  const sliced = ranked.slice(0, Math.max(1, limit));
  const pointers = sliced.map(({ doc, score }) => {
    const fresh = computeFreshness(doc, repoHeads);
    const pointer = {
      uri: `kb://${doc.id}`,
      abs_path: doc.abs_path,
      projects: doc.projects,
      kind: doc.kind,
      title: doc.title,
      gist: computeGist(doc),
      score,
      freshness: fresh.label,
    };
    if (doc.cue) pointer.cue = doc.cue;
    if (!legacy) {
      const warning = issues.get(doc.id) || (doc.status !== 'active' ? doc.status : ['drifted','missing_repo'].includes(fresh.status) ? fresh.status : '');
      pointer.reason = files.length ? 'watched path' : project ? 'project' : 'query';
      pointer.source = doc.rel_path;
      pointer.status = warning || fresh.status;
      if (warning) {
        pointer.gist = '[review required] ' + warning;
        pointer.title = 'Historical reference';
        delete pointer.cue;
      }
    }
    return pointer;
  });

  const packed = packPointers(pointers, max_tokens, formatPointerLine);
  const lines = packed.items.map(formatPointerLine);
  if (packed.truncated) {
    lines.push(
      `[truncated: ${packed.omittedCount} more matches omitted to fit max_tokens=${max_tokens}. Narrow with project/kind/tags or increase max_tokens.]`
    );
  }
  const text = lines.length > 0 ? lines.join('\n') : 'No matching notes found.';
  const budgeted = enforceBudget(text, max_tokens, {
    hint: 'Narrow with project, kind, tags, or increase max_tokens.',
  });

  return {
    results: packed.items,
    total_matches: ranked.length,
    omitted: packed.omittedCount,
    truncated: packed.truncated || budgeted.truncated,
    tokens: budgeted.tokens,
    text: budgeted.text,
  };
}

export function routeContext(db, registry, { query = '', project = '', max_tokens = 450 } = {}) {
  const repoHeads = buildRepoHeadsMap(registry);
  const issues = warnings(db,repoHeads);
  const effectiveProject = String(project || '').trim();
  const hasProjectFilter = effectiveProject.length > 0;
  const wantProject = effectiveProject.toLowerCase();
  const projectRows = db.prepare(`SELECT * FROM docs WHERE kind = 'project'`).all();
  const projectDocs = new Map();
  for (const row of projectRows) {
    const doc = hydrateDocRow(row);
    for (const p of doc.projects) projectDocs.set(String(p).toLowerCase(), doc);
    projectDocs.set(path.posix.basename(doc.id).toLowerCase(), doc);
  }

  const registeredProjects = registry?.projects || [];
  const visibleProjects = hasProjectFilter
    ? registeredProjects.filter((proj) => String(proj.slug || '').toLowerCase() === wantProject)
    : registeredProjects;

  const catalog = [];
  for (const proj of visibleProjects) {
    const head = repoHeads[proj.slug];
    const pdoc = projectDocs.get(String(proj.slug || '').toLowerCase());
    let freshness = 'unverified';
    if (pdoc) {
      freshness = computeFreshness(pdoc, repoHeads).label;
    } else if (head && !head.missing && head.shortSha) {
      freshness = `repo@${head.shortSha}`;
    } else if (head && head.missing) {
      freshness = 'missing_repo';
    }
    catalog.push({
      slug: proj.slug,
      name: proj.name,
      cbm_project: proj.cbm_project || '',
      root_path: proj.root_path || '',
      summary: pdoc && (issues.has(pdoc.id) || /^(drifted|missing)/.test(freshness)) ? '[review required]' : proj.summary || (pdoc ? pdoc.summary : ''),
      freshness,
      uri: pdoc ? `kb://${pdoc.id}` : null,
    });
  }

  const lines = [];
  for (const [id,issue] of issues) {
    if (hasProjectFilter && !JSON.parse(db.prepare('SELECT projects_json FROM docs WHERE id=?').get(id).projects_json).includes(effectiveProject)) continue;
    lines.push('[review required] ' + issue + ' kb://' + id);
    if (lines.length === 3) break;
  }
  lines.push(`# L0 Catalog (${registry?.vault_name || 'kb-vault'})`);
  if (catalog.length === 0) {
    lines.push(
      hasProjectFilter
        ? `(no project matching "${effectiveProject}")`
        : '(no projects registered)'
    );
  } else {
    for (const c of catalog) {
      const cbmPart = c.cbm_project ? `cbm=${c.cbm_project}` : '';
      const uriPart = c.uri ? ` ${c.uri}` : '';
      lines.push(`- ${c.slug}${uriPart} | ${c.summary || c.name} | ${c.freshness}${cbmPart ? ' | ' + cbmPart : ''}`);
    }
  }

  const lessonCandidates = [];
  if (hasProjectFilter) {
    const queryTokens = normalizeQueryForFts(query).tokens;
    const gotchaRows = db.prepare(`SELECT * FROM docs WHERE kind = 'gotcha'`).all();
    for (const row of gotchaRows) {
      const doc = hydrateDocRow(row);
      if (doc.status && String(doc.status).toLowerCase() !== 'active') continue;
      if (!doc.projects.map((p) => p.toLowerCase()).includes(wantProject)) continue;
      const cueTokens = extractQueryTokens(doc.cue || '');
      let cueScore = 0;
      for (const tok of queryTokens) {
        if (cueTokens.some((ct) => ct === tok || (tok.length >= 3 && ct.startsWith(tok)))) {
          cueScore += 1;
        }
      }
      const fresh = computeFreshness(doc, repoHeads);
      if (issues.has(doc.id) || ['drifted','missing_repo'].includes(fresh.status)) continue;
      lessonCandidates.push({
        uri: `kb://${doc.id}`,
        kind: 'gotcha',
        title: doc.title,
        projects: doc.projects,
        cue: doc.cue || '',
        gist: computeGist(doc),
        freshness: fresh.label,
        score: cueScore,
      });
    }
    lessonCandidates.sort((a, b) => b.score - a.score || a.uri.localeCompare(b.uri));
  }

  function formatLessonLine(l) {
    return `- ${l.uri} (gotcha${hasProjectFilter ? ` [${effectiveProject}]` : ''}) — ${l.title}: ${l.cue || l.gist}`;
  }

  const lessonReserve =
    hasProjectFilter && lessonCandidates.length > 0
      ? estimateTokens(
          '## Project Lessons\n' + lessonCandidates.slice(0, 3).map(formatLessonLine).join('\n')
        ) +
        10
      : 0;

  let pointers = [];
  if (query || hasProjectFilter) {
    const catalogTokens = estimateTokens(lines.join('\n'));
    const pointerBudget = Math.max(80, max_tokens - catalogTokens - lessonReserve - 25);
    const searchRes = searchNotes(db, registry, {
      query,
      project: effectiveProject,
      limit: 3,
      max_tokens: pointerBudget,
      repoHeads,
    });
    pointers = searchRes.results;
  }

  // Project Lessons take precedence for active project gotchas; drop them from
  // Top Pointers so the same URI is never rendered twice.
  const lessons = lessonCandidates.slice(0, 3);
  const lessonUris = new Set(lessons.map((l) => l.uri));
  pointers = pointers.filter((p) => !lessonUris.has(p.uri));

  if (pointers.length > 0) {
    lines.push('');
    lines.push('## Top Pointers');
    for (const p of pointers) {
      lines.push(formatPointerLine(p));
    }
  }
  if (lessons.length > 0) {
    lines.push('');
    lines.push('## Project Lessons');
    for (const l of lessons) {
      lines.push(formatLessonLine(l));
    }
  }

  const budgeted = enforceBudget(lines.join('\n'), max_tokens, {
    hint: 'Use kb_search or kb_read with a specific project/uri.',
  });

  return {
    catalog,
    pointers,
    lessons,
    truncated: budgeted.truncated,
    tokens: budgeted.tokens,
    text: budgeted.text,
  };
}

function resolveNoteRow(db, rawUri) {
  const cleaned = String(rawUri || '').trim();
  if (!cleaned) return { row: null, inlineSection: '' };

  let target = cleaned.replace(/^kb:\/\//i, '');
  let inlineSection = '';
  const hashIdx = target.indexOf('#');
  if (hashIdx !== -1) {
    inlineSection = target.slice(hashIdx + 1).trim();
    target = target.slice(0, hashIdx).trim();
  }
  const withoutExt = target.replace(/\.md$/i, '').replace(/^\.\//, '');

  let row =
    db.prepare(`SELECT * FROM docs WHERE id = ?`).get(withoutExt) ||
    db.prepare(`SELECT * FROM docs WHERE rel_path = ?`).get(target) ||
    db.prepare(`SELECT * FROM docs WHERE rel_path = ?`).get(`${withoutExt}.md`);

  if (!row) {
    // Try matching by unique basename (e.g. "orders-api" -> "projects/orders-api")
    const matches = db
      .prepare(`SELECT * FROM docs WHERE id LIKE ? OR rel_path LIKE ?`)
      .all(`%/${withoutExt}`, `%/${withoutExt}.md`);
    if (matches.length === 1) {
      row = matches[0];
    }
  }

  return { row, inlineSection };
}

function findMatchingSection(sections, requested) {
  const clean = String(requested || '').replace(/^#/, '').trim();
  if (!clean) return null;
  const cleanLower = clean.toLowerCase();
  const cleanSlug = slugifyHeading(clean);
  const cleanUni = unicodeSlug(clean);

  return (
    sections.find((s) => s.anchor === cleanLower) ||
    sections.find((s) => s.anchor === cleanSlug) ||
    sections.find((s) => unicodeSlug(s.heading) === cleanUni) ||
    sections.find((s) => s.heading.toLowerCase() === cleanLower) ||
    sections.find((s) => s.anchor.includes(cleanSlug) || s.heading.toLowerCase().includes(cleanLower)) ||
    null
  );
}

export function readNote(db, registry, { uri, section = '', format = 'card', max_tokens = 1200 } = {}) {
  const { row, inlineSection } = resolveNoteRow(db, uri);
  if (!row) {
    return {
      found: false,
      error: `Note not found: ${uri}`,
      text: `Error: Note not found for uri "${uri}".`,
      tokens: estimateTokens(`Error: Note not found for uri "${uri}".`),
      truncated: false,
    };
  }

  const doc = hydrateDocRow(row);
  const sections = db
    .prepare(`SELECT anchor, heading, level, body FROM sections WHERE doc_id = ? ORDER BY rowid ASC`)
    .all(doc.id);
  doc.sections = sections;

  const repoHeads = buildRepoHeadsMap(registry);
  const fresh = computeFreshness(doc, repoHeads);
  const effectiveSection = String(section || inlineSection || '').replace(/^#/, '').trim();
  const effectiveFormat = effectiveSection ? 'section' : String(format || 'card').toLowerCase();

  let rendered = '';
  let payload = {
    found: true,
    uri: `kb://${doc.id}`,
    abs_path: doc.abs_path,
    kind: doc.kind,
    title: doc.title,
    projects: doc.projects,
    tags: doc.tags,
    status: doc.status,
    freshness: fresh.label,
    format: effectiveFormat,
    sections: sections.map((s) => `#${s.anchor}`),
  };
  if (doc.cue) payload.cue = doc.cue;
  if (doc.evidence) payload.evidence = doc.evidence;

  if (effectiveFormat === 'capsule') {
    const capsule = extractCapsule(doc);
    if (doc.cue) capsule.cue = doc.cue;
    if (doc.evidence) capsule.evidence = doc.evidence;
    payload.capsule = capsule;
    const lines = [
      `# Capsule: ${doc.title} (${payload.uri})`,
      `freshness: ${fresh.label} | projects: ${doc.projects.join(', ') || '-'} | path: ${doc.abs_path}`,
    ];
    if (capsule.summary) lines.push(`summary: ${capsule.summary}`);
    if (doc.cue) lines.push(`cue: ${doc.cue}`);
    if (doc.evidence) lines.push(`evidence: ${doc.evidence}`);
    if (capsule.invariants.length > 0) {
      lines.push('## Invariants');
      for (const inv of capsule.invariants) lines.push(`- ${inv}`);
    }
    if (capsule.code_pointers.length > 0) {
      lines.push('## Code Pointers');
      for (const cp of capsule.code_pointers) lines.push(`- ${cp}`);
    }
    if (capsule.decisions.length > 0) {
      lines.push('## Decisions');
      for (const dec of capsule.decisions) lines.push(`- ${dec}`);
    }
    if (
      capsule.invariants.length === 0 &&
      capsule.code_pointers.length === 0 &&
      capsule.decisions.length === 0
    ) {
      lines.push('');
      lines.push(doc.body);
    }
    rendered = lines.join('\n');
  } else if (effectiveFormat === 'section') {
    const sec = findMatchingSection(sections, effectiveSection);
    if (!sec) {
      const avail = sections.map((s) => `#${s.anchor} (${s.heading})`).join(', ') || '(none)';
      const msg = `Section "#${effectiveSection}" not found in ${payload.uri}. Available sections: ${avail}`;
      return {
        ...payload,
        found: false,
        error: msg,
        text: msg,
        tokens: estimateTokens(msg),
        truncated: false,
      };
    }
    payload.section = sec;
    const headingPrefix = '#'.repeat(sec.level || 2);
    rendered = [
      `${payload.uri}#${sec.anchor} | ${doc.title} | ${fresh.label}`,
      `${headingPrefix} ${sec.heading}`,
      '',
      sec.body,
    ].join('\n');
  } else {
    const headerLines = [
      `# ${doc.title}`,
      `uri: ${payload.uri} | kind: ${doc.kind} | status: ${doc.status} | freshness: ${fresh.label}`,
      `projects: ${doc.projects.join(', ') || '-'} | tags: ${doc.tags.join(', ') || '-'}`,
      `path: ${doc.abs_path}`,
    ];
    if (doc.summary) headerLines.push(`summary: ${doc.summary}`);
    if (doc.cue) headerLines.push(`cue: ${doc.cue}`);
    if (doc.evidence) headerLines.push(`evidence: ${doc.evidence}`);
    if (sections.length > 0) {
      headerLines.push(`sections: ${sections.map((s) => `#${s.anchor}`).join(' ')}`);
    }
    headerLines.push('', doc.body);
    rendered = headerLines.join('\n');
  }

  const budgeted = enforceBudget(rendered, max_tokens, {
    hint:
      sections.length > 0
        ? `Narrow with section="#${sections[0].anchor}" or format="capsule", or increase max_tokens.`
        : 'Try format="capsule" or increase max_tokens.',
  });

  return {
    ...payload,
    text: budgeted.text,
    tokens: budgeted.tokens,
    truncated: budgeted.truncated,
  };
}

export async function extendedSearch(db,registry,options,{graph,rerank}={}) {
  const base=searchNotes(db,registry,options);
  const project=registry.projects.find(p=>p.slug===options.project);
  let results=base.results;
  const applied=[];
  if(graph && project?.cbm_project && options.query) {
    try {
      const hits=await graph(project.cbm_project,options.query);
      const paths=new Set(hits.map(hit=>hit.file_path||hit.file).filter(Boolean));
      const matched=new Set();
      for(const row of results) {
        const patterns=JSON.parse(db.prepare('SELECT watched_paths_json FROM docs WHERE id=?').get(row.uri.slice(5)).watched_paths_json);
        if((patterns[options.project]??[]).some(pattern=>[...paths].some(file=>matchGlob(file,pattern)))) matched.add(row.uri);
      }
      if(matched.size) {
        results=[...results].sort((a,b)=>Number(matched.has(b.uri))-Number(matched.has(a.uri)));
        applied.push('graph');
      }
    } catch {}
  }
  if(rerank && results.length>1 && options.query) {
    try {
      const sorted=await rerank(options.query,results.map(({uri,title,gist})=>({uri,title,gist})));
      const byUri=new Map(results.map(r=>[r.uri,r]));
      if(sorted.length===results.length && new Set(sorted.map(r=>r.uri)).size===results.length && sorted.every(r=>byUri.has(r.uri))) {
        results=sorted.map(r=>byUri.get(r.uri));
        applied.push('rerank');
      }
    } catch {}
  }
  if(!applied.length) return base;
  const packed=enforceBudget(results.map(formatPointerLine).join('\n'),options.max_tokens??600);
  return {...base,results,applied,text:packed.text,tokens:packed.tokens,truncated:base.truncated||packed.truncated};
}
