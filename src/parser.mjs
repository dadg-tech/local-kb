import path from 'node:path';
import { parseFrontmatter } from './yaml.mjs';

export const NOTE_DIRS = ['projects', 'contracts', 'adr', 'gotchas'];

export const KIND_TO_DIR = {
  project: 'projects',
  contract: 'contracts',
  adr: 'adr',
  gotcha: 'gotchas',
};

export const DIR_TO_KIND = {
  projects: 'project',
  contracts: 'contract',
  adr: 'adr',
  gotchas: 'gotcha',
};

const CYRILLIC_MAP = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh',
  з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o',
  п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

export function transliterate(text) {
  let out = '';
  for (const ch of String(text || '').toLowerCase()) {
    out += CYRILLIC_MAP[ch] !== undefined ? CYRILLIC_MAP[ch] : ch;
  }
  return out;
}

export function slugifyHeading(text) {
  const cleaned = String(text || '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_~]/g, '')
    .trim();
  const latinized = transliterate(cleaned)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return latinized || 'section';
}

export function unicodeSlug(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

export function extractWikilinks(body) {
  const links = [];
  const seen = new Set();
  const text = String(body || '');
  const re = /\[\[([^\[\]]+)\]\]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1].trim();
    if (!raw) continue;
    const withoutAlias = raw.split('|')[0].trim();
    const target = withoutAlias.split('#')[0].trim();
    if (target && !seen.has(target)) {
      seen.add(target);
      links.push(target);
    }
  }
  return links;
}

export function extractSections(body) {
  const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  const anchorCounts = new Map();

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let current = null;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      if (current) current.lines.push(line);
      continue;
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{2,3})\s+(.+?)\s*#*$/);
      if (headingMatch) {
        if (current) {
          sections.push({
            anchor: current.anchor,
            heading: current.heading,
            level: current.level,
            body: current.lines.join('\n').trim(),
          });
        }
        const level = headingMatch[1].length;
        const heading = headingMatch[2].trim();
        const baseAnchor = slugifyHeading(heading);
        const count = (anchorCounts.get(baseAnchor) || 0) + 1;
        anchorCounts.set(baseAnchor, count);
        const anchor = count === 1 ? baseAnchor : `${baseAnchor}-${count}`;
        current = { anchor, heading, level, lines: [] };
        continue;
      }
    }

    if (current) {
      current.lines.push(line);
    }
  }

  if (current) {
    sections.push({
      anchor: current.anchor,
      heading: current.heading,
      level: current.level,
      body: current.lines.join('\n').trim(),
    });
  }

  return sections;
}

function extractBulletsOrLines(text) {
  if (!text) return [];
  const lines = String(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const items = [];
  for (const line of lines) {
    if (/^[-*+]\s+/.test(line)) {
      items.push(line.replace(/^[-*+]\s+/, '').trim());
    } else if (/^\d+\.\s+/.test(line)) {
      items.push(line.replace(/^\d+\.\s+/, '').trim());
    } else if (!line.startsWith('```') && !line.startsWith('~~~')) {
      items.push(line);
    }
  }
  return items;
}

function matchSectionGroup(heading) {
  const h = String(heading || '').toLowerCase();
  if (/(^|\b)(invariants?|constraints?|rules?|must|never|инварианты?|ограничения?|правила)(\b|$)/i.test(h)) {
    return 'invariants';
  }
  if (/(code\s*pointers?|pointers?|key\s*files?|entry\s*points?|files|указатели|ключевые\s*файлы|точки\s*входа)/i.test(h)) {
    return 'code_pointers';
  }
  if (/(decisions?|adr|решения?|выбор|итог)/i.test(h)) {
    return 'decisions';
  }
  return null;
}

export function extractCapsule(doc) {
  const fm = doc.frontmatter || {};
  const invariants = Array.isArray(fm.invariants) ? fm.invariants.map(String) : [];
  const code_pointers = Array.isArray(fm.code_pointers) ? fm.code_pointers.map(String) : [];
  const decisions = Array.isArray(fm.decisions) ? fm.decisions.map(String) : [];

  for (const sec of doc.sections || []) {
    const group = matchSectionGroup(sec.heading);
    if (!group) continue;
    const extracted = extractBulletsOrLines(sec.body);
    if (group === 'invariants') invariants.push(...extracted);
    else if (group === 'code_pointers') code_pointers.push(...extracted);
    else if (group === 'decisions') decisions.push(...extracted);
  }

  const dedup = (arr) => [...new Set(arr.filter(Boolean))];
  return {
    summary: doc.summary || '',
    invariants: dedup(invariants),
    code_pointers: dedup(code_pointers),
    decisions: dedup(decisions),
  };
}

function normalizeStringArray(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
  if (typeof val === 'string') return [val.trim()].filter(Boolean);
  return [];
}

function normalizeWatchedPaths(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    const list = normalizeStringArray(v);
    if (list.length > 0) out[String(k)] = list;
  }
  return out;
}

function normalizeVerifiedCommits(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== null && v !== undefined && String(v).trim() !== '') {
      out[String(k)] = String(v).trim();
    }
  }
  return out;
}

function extractFirstHeading(body) {
  const match = String(body || '').match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : '';
}

function extractSectionFirstItem(sections, headingName) {
  const target = String(headingName || '').trim().toLowerCase();
  if (!target) return '';
  const sec = (sections || []).find((s) => String(s.heading || '').trim().toLowerCase() === target);
  if (!sec) return '';
  for (const rawLine of String(sec.body || '').replace(/\r\n/g, '\n').split('\n')) {
    let line = rawLine.trim();
    if (!line) continue;
    if (/^[-*+]\s+/.test(line)) {
      line = line.replace(/^[-*+]\s+/, '').trim();
    } else if (/^\d+\.\s+/.test(line)) {
      line = line.replace(/^\d+\.\s+/, '').trim();
    }
    if (!line || line.startsWith('```') || line.startsWith('~~~')) continue;
    return line;
  }
  return '';
}

export function parseNote(rawContent, { relPath = '', absPath = '' } = {}) {
  const { data: fm, body, hasFrontmatter } = parseFrontmatter(rawContent);
  const normalizedRel = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const topDir = normalizedRel.split('/')[0];
  const inferredKind = DIR_TO_KIND[topDir] || 'note';
  const defaultId = normalizedRel ? normalizedRel.replace(/\.md$/i, '') : slugifyHeading(fm.title || 'note');

  const id = fm.id ? String(fm.id).trim() : defaultId;
  const kind = fm.kind ? String(fm.kind).trim().toLowerCase() : inferredKind;
  const title = fm.title
    ? String(fm.title).trim()
    : extractFirstHeading(body) || path.basename(defaultId);
  const projects = normalizeStringArray(fm.projects);
  const tags = normalizeStringArray(fm.tags);
  const status = fm.status ? String(fm.status).trim() : 'active';
  const summary = fm.summary !== undefined && fm.summary !== null ? String(fm.summary).trim() : '';
  const verified_commits = normalizeVerifiedCommits(fm.verified_commits);
  const verified_at = fm.verified_at ? String(fm.verified_at).trim() : '';
  const watched_paths = normalizeWatchedPaths(fm.watched_paths);
  const supersedes = normalizeStringArray(fm.supersedes);

  const links = extractWikilinks(body);
  const sections = extractSections(body);

  const fmCue = fm.cue !== undefined && fm.cue !== null ? String(fm.cue).trim() : '';
  const fmEvidence = fm.evidence !== undefined && fm.evidence !== null ? String(fm.evidence).trim() : '';
  const cue = fmCue || extractSectionFirstItem(sections, 'cue');
  const evidence = fmEvidence || extractSectionFirstItem(sections, 'evidence');

  const doc = {
    id,
    rel_path: normalizedRel,
    abs_path: absPath,
    kind,
    title,
    projects,
    tags,
    status,
    summary,
    cue,
    evidence,
    verified_commits,
    verified_at,
    watched_paths,
    supersedes,
    claim_id: String(fm.claim_id ?? '').trim(),
    scope: String(fm.scope ?? '').trim(),
    owner: String(fm.owner ?? '').trim(),
    links,
    sections,
    body: body.trim(),
    hasFrontmatter,
    frontmatter: fm,
  };

  doc.capsule = extractCapsule(doc);
  return doc;
}
