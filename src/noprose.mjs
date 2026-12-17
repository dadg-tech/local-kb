import { extractQueryTokens, normalizeQueryForFts } from './search.mjs';

const MAX_SUMMARY_CHARS = 240;
const MAX_CODE_BLOCK_LINES = 12;
const MAX_CODE_RATIO = 0.35;
const MAX_CARD_BODY_CHARS = 3500;

function analyzeCodeBlocks(body) {
  const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let blockLines = 0;
  let blockChars = 0;
  const blocks = [];
  let totalCodeChars = 0;
  let totalCodeLines = 0;

  for (const line of lines) {
    const match = line.match(/^\s*(`{3,}|~{3,})/);
    if (match) {
      const marker = match[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        blockLines = 0;
        blockChars = 0;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        blocks.push({ lines: blockLines, chars: blockChars });
        totalCodeLines += blockLines;
        totalCodeChars += blockChars;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) {
      blockLines++;
      blockChars += line.length + 1;
    }
  }
  if (inFence && blockLines > 0) {
    blocks.push({ lines: blockLines, chars: blockChars });
    totalCodeLines += blockLines;
    totalCodeChars += blockChars;
  }

  return { blocks, totalCodeLines, totalCodeChars };
}

function hasPackageJsonScriptsDump(body) {
  const text = String(body || '');
  if (/"scripts"\s*:\s*\{/i.test(text)) return true;
  const scriptEntryMatches = text.match(
    /"(dev|start|build|test|lint|format|typecheck|check|migrate|preview)"\s*:\s*"[^"]+"/g
  );
  return Boolean(scriptEntryMatches && scriptEntryMatches.length >= 3);
}

function hasTypeInterfaceRestatement(body) {
  const text = String(body || '');
  const patterns = [
    /^\s*(?:export\s+)?interface\s+[A-Z][A-Za-z0-9_]*\s*(?:extends\s+[^{]+)?\{/m,
    /^\s*(?:export\s+)?type\s+[A-Z][A-Za-z0-9_]*\s*(?:<[^>]+>)?\s*=\s*\{/m,
    /^\s*export\s+(?:enum|class)\s+[A-Z][A-Za-z0-9_]*\s*\{/m,
  ];
  return patterns.some((re) => re.test(text));
}

function jaccardSimilarity(tokensA, tokensB) {
  if (tokensA.length === 0 || tokensB.length === 0) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

function checkNearDuplicate(note, db) {
  if (!db) return null;
  if (Array.isArray(note.supersedes) && note.supersedes.length > 0) return null;
  if (typeof note.supersedes === 'string' && note.supersedes.trim() !== '') return null;

  const queryText = `${note.title || ''} ${note.summary || ''}`.trim();
  const norm = normalizeQueryForFts(queryText);
  if (norm.tokens.length === 0) return null;

  let rows = [];
  try {
    rows = db
      .prepare(
        `SELECT d.id, d.title, d.summary
         FROM docs_fts
         JOIN docs d ON d.id = docs_fts.id
         WHERE docs_fts MATCH ?
         ORDER BY bm25(docs_fts, 0.0, 6.0, 5.5, 4.0, 3.0, 1.0) ASC
         LIMIT 5`
      )
      .all(norm.orQuery);
  } catch {
    return null;
  }

  const titleTokens = extractQueryTokens(note.title || '');
  const combinedTokens = extractQueryTokens(queryText);

  for (const row of rows) {
    if (note.id && row.id === note.id) continue;
    const rowTitleTokens = extractQueryTokens(row.title || '');
    const rowCombinedTokens = extractQueryTokens(`${row.title || ''} ${row.summary || ''}`);

    const titleSim = jaccardSimilarity(titleTokens, rowTitleTokens);
    const combinedSim = jaccardSimilarity(combinedTokens, rowCombinedTokens);

    if (titleSim >= 0.7 || combinedSim >= 0.65) {
      return {
        existing_id: row.id,
        existing_uri: `kb://${row.id}`,
        existing_title: row.title,
        similarity: Number(Math.max(titleSim, combinedSim).toFixed(2)),
      };
    }
  }
  return null;
}

const MAX_CUE_CHARS = 240;
const MAX_EVIDENCE_CHARS = 400;

export function lintNote(note, { db = null, requireExperienceTriad = false } = {}) {
  const errors = [];
  const warnings = [];

  const kind = String(note?.kind || 'note').toLowerCase();
  const summary = String(note?.summary ?? '').trim();
  const lesson = String(note?.lesson ?? '').trim();
  const cue = String(note?.cue ?? '').trim();
  const evidence = String(note?.evidence ?? '').trim();
  const body = String(note?.body ?? '').trim();

  if (!summary) {
    errors.push({
      code: 'missing_summary',
      message: 'Frontmatter `summary` is required (<= 240 chars).',
    });
  } else if (summary.length > MAX_SUMMARY_CHARS) {
    errors.push({
      code: 'summary_too_long',
      message: `Summary is ${summary.length} chars (max ${MAX_SUMMARY_CHARS}). Keep it a crisp one-liner.`,
    });
  }

  const codeStats = analyzeCodeBlocks(body);
  const longBlock = codeStats.blocks.find((b) => b.lines > MAX_CODE_BLOCK_LINES);
  if (longBlock) {
    errors.push({
      code: 'code_dump_block',
      message: `Fenced code block has ${longBlock.lines} lines (max ${MAX_CODE_BLOCK_LINES}). Point to file:line instead of pasting code.`,
    });
  }

  if (body.length > 0) {
    const codeRatio = codeStats.totalCodeChars / body.length;
    if (codeRatio > MAX_CODE_RATIO) {
      errors.push({
        code: 'code_dump_ratio',
        message: `Fenced code accounts for ${Math.round(codeRatio * 100)}% of body (max ${Math.round(MAX_CODE_RATIO * 100)}%). Replace dumps with code pointers.`,
      });
    }
  }

  if (hasPackageJsonScriptsDump(body)) {
    errors.push({
      code: 'package_json_dump',
      message: 'Avoid pasting package.json scripts listings; reference package.json or document only non-obvious commands.',
    });
  }

  if (hasTypeInterfaceRestatement(body)) {
    errors.push({
      code: 'type_restatement',
      message: 'Avoid restating TypeScript interfaces/types/classes in notes; cite file:symbol instead.',
    });
  }

  if (kind !== 'adr' && kind !== 'contract' && body.length > MAX_CARD_BODY_CHARS) {
    errors.push({
      code: 'body_too_long',
      message: `Body is ${body.length} chars (max ${MAX_CARD_BODY_CHARS} for kind="${kind}"). Split into focused notes or trim prose.`,
    });
  }

  if (kind === 'gotcha') {
    const hasLesson = Boolean(lesson || summary);
    if (requireExperienceTriad) {
      if (!cue) {
        errors.push({
          code: 'missing_cue',
          message: 'Gotcha requires a concrete trigger/situation in `cue` (<= 240 chars).',
        });
      } else if (cue.length > MAX_CUE_CHARS) {
        errors.push({
          code: 'cue_too_long',
          message: `Cue is ${cue.length} chars (max ${MAX_CUE_CHARS}). Keep it to the trigger situation.`,
        });
      }

      if (!evidence) {
        errors.push({
          code: 'missing_evidence',
          message: 'Gotcha requires observable proof in `evidence` (error, log, commit SHA, command, or file:line; <= 400 chars).',
        });
      } else if (evidence.length > MAX_EVIDENCE_CHARS) {
        errors.push({
          code: 'evidence_too_long',
          message: `Evidence is ${evidence.length} chars (max ${MAX_EVIDENCE_CHARS}). Cite the minimal observable proof.`,
        });
      }

      if (!hasLesson && !summary) {
        errors.push({
          code: 'missing_lesson',
          message: 'Gotcha requires an actionable `lesson` (or `summary`).',
        });
      }
    } else {
      if (!cue) {
        warnings.push({
          code: 'missing_cue',
          message: 'Gotcha has no `cue`; add a concrete trigger situation for Experience Library surfacing.',
        });
      }
      if (!evidence) {
        warnings.push({
          code: 'missing_evidence',
          message: 'Gotcha has no `evidence`; add observable proof (error, log, commit SHA, command, or file:line).',
        });
      }
    }
  }

  const dup = checkNearDuplicate(note, db);
  if (dup) {
    errors.push({
      code: 'near_duplicate',
      message: `Near-duplicate of ${dup.existing_uri} ("${dup.existing_title}", similarity=${dup.similarity}). Update the existing note or set \`supersedes: ["${dup.existing_id}"]\`.`,
      duplicate: dup,
    });
  }

  if (!note?.projects || (Array.isArray(note.projects) && note.projects.length === 0)) {
    warnings.push({
      code: 'no_projects',
      message: 'No `projects` specified; note will not be linked to repo drift tracking.',
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}
