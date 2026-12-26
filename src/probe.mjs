import { spawnSync } from 'node:child_process';
import { estimateTokens } from './budget.mjs';
import { readNote, routeContext, searchNotes } from './search.mjs';

function round(value, digits = 4) {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(digits));
}

function nowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function renderTemplate(template, vars) {
  let out = String(template || '');
  for (const [key, value] of Object.entries(vars)) {
    out = out.split(`{{${key}}}`).join(String(value ?? ''));
  }
  return out;
}

function extractKbUris(text) {
  const seen = new Set();
  const uris = [];
  const re = /kb:\/\/[A-Za-z0-9][A-Za-z0-9._/-]*/g;
  let match;
  while ((match = re.exec(String(text || ''))) !== null) {
    const uri = match[0].replace(/[.,;:]+$/, '');
    if (!seen.has(uri)) {
      seen.add(uri);
      uris.push(uri);
    }
  }
  return uris;
}

function matchExpectedCues(expectedCues, haystackLower) {
  const matched = [];
  const missed = [];
  for (const cue of expectedCues) {
    const needle = String(cue).toLowerCase();
    if (needle && haystackLower.includes(needle)) matched.push(String(cue));
    else missed.push(String(cue));
  }
  return { matched, missed };
}

function runSearchVariant(db, registry, task, variant, started) {
  const opts = {
    query: task.query || '',
    project: task.project || '',
    kind: variant.kind || '',
    tags: variant.tags || [],
    limit: variant.limit ?? 10,
    max_tokens: variant.max_tokens ?? 600,
  };
  // `hybrid` is accepted for spec parity; this offline probe runs the lexical path.
  const res = searchNotes(db, registry, opts);
  const items = res.results || [];
  let tokens = res.tokens || 0;
  let readRes = null;
  const readFormat = variant.read_format || task.read_format;
  if (readFormat && items.length > 0 && items[0].uri) {
    const fmt = String(readFormat).toLowerCase() === 'capsule' ? 'capsule' : 'card';
    readRes = readNote(db, registry, {
      uri: items[0].uri,
      format: fmt,
      max_tokens: variant.read_max_tokens ?? 1200,
    });
    tokens += readRes.tokens || 0;
  }
  const haystack = items.map((item) => item.cue || '').join(' ');
  return {
    items,
    uris: items.map((item) => item.uri),
    cueHaystack: haystack,
    tokens,
    ms: nowMs() - started,
    passed: true,
    read_format: readFormat || null,
    read_uri: readRes?.uri || null,
  };
}

function runRouteVariant(db, registry, task, variant, started) {
  const res = routeContext(db, registry, {
    query: task.query || '',
    project: task.project || '',
    max_tokens: variant.max_tokens ?? 450,
  });
  const combined = [];
  const seen = new Set();
  for (const item of [...(res.pointers || []), ...(res.lessons || [])]) {
    if (!item || !item.uri || seen.has(item.uri)) continue;
    seen.add(item.uri);
    combined.push(item);
  }
  return {
    items: combined,
    uris: combined.map((item) => item.uri),
    cueHaystack: combined.map((item) => item.cue || '').join(' '),
    tokens: res.tokens || 0,
    ms: nowMs() - started,
    passed: true,
  };
}

function runExecVariant(task, variant, started) {
  const command = variant.command ?? task.command ?? '';
  const rendered = renderTemplate(command, {
    query: task.query || '',
    project: task.project || '',
    task_id: task.id || '',
  });
  if (!rendered.trim()) {
    return {
      items: [],
      uris: [],
      cueHaystack: '',
      tokens: 0,
      ms: nowMs() - started,
      passed: false,
      exit_code: -1,
      output: '',
      error: 'missing command template',
    };
  }
  const timeoutMs = Number(variant.timeout_ms ?? task.timeout_ms ?? 30000) || 30000;
  const result = spawnSync(rendered, {
    shell: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    cwd: variant.cwd || task.cwd || undefined,
    env: process.env,
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  const expectRegex = variant.expect_regex ?? task.expect_regex;
  let regexOk = true;
  if (expectRegex !== undefined && expectRegex !== null && String(expectRegex) !== '') {
    try {
      const re = expectRegex instanceof RegExp ? expectRegex : new RegExp(String(expectRegex), 'm');
      regexOk = re.test(output);
    } catch {
      regexOk = false;
    }
  }
  const exitCode = result.status === null || result.status === undefined ? -1 : result.status;
  const passed = !result.error && exitCode === 0 && regexOk;
  return {
    items: [],
    uris: extractKbUris(output),
    cueHaystack: output,
    tokens: estimateTokens(output),
    ms: nowMs() - started,
    passed,
    exit_code: exitCode,
    output,
    error: result.error ? String(result.error.message || result.error) : regexOk ? '' : 'expect_regex did not match',
  };
}

function evaluateTaskResult(task, raw) {
  const expectedUris = Array.isArray(task.expected_uris) ? task.expected_uris.map(String) : [];
  const expectedCues = Array.isArray(task.expected_cues) ? task.expected_cues.map(String) : [];
  const uris = Array.isArray(raw.uris) ? raw.uris : [];

  const matchedUris = expectedUris.filter((uri) => uris.includes(uri));
  const missedUris = expectedUris.filter((uri) => !uris.includes(uri));
  const recall = expectedUris.length === 0 ? 1 : matchedUris.length / expectedUris.length;

  let reciprocalRank = 0;
  for (const uri of expectedUris) {
    const idx = uris.indexOf(uri);
    if (idx !== -1) {
      reciprocalRank = Math.max(reciprocalRank, 1 / (idx + 1));
    }
  }

  const haystackLower = String(raw.cueHaystack || '').toLowerCase();
  const { matched: matchedCues, missed: missedCues } = matchExpectedCues(expectedCues, haystackLower);

  return {
    id: task.id || '',
    project: task.project || '',
    query: task.query || '',
    expected_uris: expectedUris,
    found_uris: uris,
    matched_uris: matchedUris,
    missed_uris: missedUris,
    recall_at_5: expectedUris.length ? expectedUris.filter(u=>uris.slice(0,5).includes(u)).length / expectedUris.length : null,
    recall: round(recall),
    reciprocal_rank: round(reciprocalRank),
    expected_cues: expectedCues,
    matched_cues: matchedCues,
    missed_cues: missedCues,
    tokens: raw.tokens || 0,
    ms: round(raw.ms || 0, 2),
    passed: raw.passed !== false,
    ...(raw.read_format ? { read_format: raw.read_format, read_uri: raw.read_uri } : {}),
    ...(raw.exit_code !== undefined ? { exit_code: raw.exit_code } : {}),
    ...(raw.error ? { error: raw.error } : {}),
  };
}

function summarizeVariantTasks(tasks, mode) {
  const total = tasks.length;
  const avg = (fn) => (total === 0 ? 0 : tasks.reduce((sum, t) => sum + fn(t), 0) / total);
  const uriRecall = avg((t) => t.recall);
  const mrr = avg((t) => t.reciprocal_rank);
  const totalExpectedCues = tasks.reduce((sum, t) => sum + t.expected_cues.length, 0);
  const totalMatchedCues = tasks.reduce((sum, t) => sum + t.matched_cues.length, 0);
  const cueHitRate = totalExpectedCues === 0 ? 0 : totalMatchedCues / totalExpectedCues;
  const avgTokens = avg((t) => t.tokens);
  const avgMs = avg((t) => t.ms);
  const passRate = mode === 'exec' ? avg((t) => (t.passed ? 1 : 0)) : 1;
  return {
    tasks_total: total,
    recall_at_5:tasks.some(t=>t.recall_at_5!==null)
      ? round(tasks.reduce((sum,t)=>sum+(t.recall_at_5??0),0)/tasks.filter(t=>t.recall_at_5!==null).length) : null,
    uri_recall: round(uriRecall),
    mrr: round(mrr),
    cue_hit_rate: round(cueHitRate),
    avg_tokens: round(avgTokens, 2),
    avg_ms: round(avgMs, 2),
    pass_rate: round(passRate),
  };
}

export function runProbe(spec, { vaultDir = '', cacheDir = '', db, registry } = {}) {
  if (!db) throw new Error('runProbe requires an open index db');
  const safeSpec = spec && typeof spec === 'object' ? spec : {};
  const tasks = Array.isArray(safeSpec.tasks) ? safeSpec.tasks : [];
  const variantsSpec = Array.isArray(safeSpec.variants) ? safeSpec.variants : [];
  const probeName = String(safeSpec.name || 'kb-retrieval-probe');

  const outcomes = Array.isArray(safeSpec.outcomes) ? safeSpec.outcomes : [];
  const variants = variantsSpec.map((variantSpec, variantIndex) => {
    const name = String(variantSpec?.name || `variant-${variantIndex + 1}`);
    const mode = String(variantSpec?.mode || 'search').toLowerCase();
    const taskReports = [];

    for (const task of tasks) {
      const started = nowMs();
      let raw;
      if (mode === 'route') {
        raw = runRouteVariant(db, registry, task, variantSpec, started);
      } else if (mode === 'exec') {
        raw = runExecVariant(task, variantSpec, started);
      } else {
        raw = runSearchVariant(db, registry, task, variantSpec, started);
      }
      taskReports.push(evaluateTaskResult(task, raw));
    }

    const metrics = summarizeVariantTasks(taskReports, mode);
    return {
      name,
      mode,
      metrics,
      ...metrics,
      tasks: taskReports,
    };
  });

  const ranked = variants
    .map((variant, index) => ({ variant, index }))
    .sort((a, b) => {
      const ma = a.variant.metrics;
      const mb = b.variant.metrics;
      if (mb.uri_recall !== ma.uri_recall) return mb.uri_recall - ma.uri_recall;
      if (mb.mrr !== ma.mrr) return mb.mrr - ma.mrr;
      if (ma.avg_tokens !== mb.avg_tokens) return ma.avg_tokens - mb.avg_tokens;
      return a.index - b.index;
    });
  const winnerEntry = ranked[0] || null;
  const winner = winnerEntry ? winnerEntry.variant : null;

  const missedTasks = [];
  if (winner) {
    for (const task of winner.tasks) {
      const execFailed = winner.mode === 'exec' && task.passed === false;
      if (task.missed_uris.length === 0 && task.missed_cues.length === 0 && !execFailed) continue;
      const suggestions = [];
      for (const cue of task.missed_cues) {
        suggestions.push(
          `Add or update \`cue\` with "${cue}" on the gotcha note for query "${task.query}"${task.project ? ` (project: ${task.project})` : ''}.`
        );
      }
      for (const uri of task.missed_uris) {
        suggestions.push(
          `Add or strengthen a \`gotcha\` note matching "${task.query}" so retrieval surfaces ${uri}${task.project ? ` (project: ${task.project})` : ''}.`
        );
      }
      if (execFailed) {
        suggestions.push(
          `Fix the exec harness command for task "${task.id}" (exit_code=${task.exit_code ?? 'unknown'}).`
        );
      }
      if (suggestions.length === 0) {
        suggestions.push(`Add a \`gotcha\` with a concrete \`cue\` for query "${task.query}".`);
      }
      missedTasks.push({
        task_id: task.id,
        project: task.project,
        query: task.query,
        variant: winner.name,
        missed_uris: task.missed_uris,
        missed_cues: task.missed_cues,
        suggestions,
      });
    }
  }

  return {
    name: probeName,
    tasks_total: tasks.length,
    outcomes,
    regressions: outcomes.filter(pair=>pair?.without?.passed === true && pair.with?.passed === false),
    variants,
    recommendation: {
      winner: winner ? winner.name : null,
      ranking: ranked.map((entry) => entry.variant.name),
      winner_metrics: winner ? winner.metrics : null,
      missed_tasks: missedTasks,
    },
  };
}

export function createDefaultProbeSpec(registry = {}) {
  const projects = Array.isArray(registry?.projects) ? registry.projects : [];
  const tasks = projects.map((project, index) => {
    const summary = String(project.summary || project.name || project.slug || '').trim();
    const query = summary.split(/\s+/).filter(Boolean).slice(0, 8).join(' ') || project.slug;
    return {
      id: `t${index + 1}`,
      project: project.slug,
      query,
      expected_uris: [`kb://projects/${project.slug}`],
      expected_cues: [],
    };
  });

  if (tasks.length === 0) {
    tasks.push({
      id: 't1',
      project: '',
      query: 'kb',
      expected_uris: [],
      expected_cues: [],
    });
  }

  return {
    name: 'kb-retrieval-probe',
    tasks,
    variants: [
      { name: 'baseline-fts', mode: 'search', hybrid: false, limit: 5, max_tokens: 600 },
      { name: 'route-capsule', mode: 'route', max_tokens: 450 },
    ],
  };
}

export function formatProbeMarkdown(result) {
  const lines = [];
  lines.push(`# Probe: ${result.name}`);
  lines.push('');
  lines.push(`Tasks: ${result.tasks_total}`);
  lines.push('');
  lines.push('| Variant | Mode | URI Recall | MRR | Cue Hit | Avg Tokens | Avg ms | Pass Rate |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const v of result.variants || []) {
    const m = v.metrics || v;
    lines.push(
      `| ${v.name} | ${v.mode} | ${Number(m.uri_recall).toFixed(3)} | ${Number(m.mrr).toFixed(3)} | ${Number(m.cue_hit_rate).toFixed(3)} | ${m.avg_tokens} | ${m.avg_ms} | ${Number(m.pass_rate).toFixed(2)} |`
    );
  }
  lines.push('');
  for (const v of result.variants || []) {
    lines.push(v.name + ' Recall@5 ' + (v.metrics?.recall_at_5 ?? 'n/a'));
  }
  for (const pair of result.regressions || []) lines.push('Regression ' + pair.id + ' (pass to fail)');
  const rec = result.recommendation || {};
  if (rec.winner) {
    lines.push(`Recommended: **${rec.winner}**`);
  } else {
    lines.push('Recommended: none (no variants configured)');
  }
  const missed = rec.missed_tasks || [];
  if (missed.length === 0) {
    lines.push('Missed tasks: none');
  } else {
    lines.push(`Missed tasks (${missed.length}):`);
    for (const task of missed) {
      lines.push(`- ${task.task_id || '(task)'} — ${task.query}${task.project ? ` [${task.project}]` : ''}`);
      for (const suggestion of task.suggestions || []) {
        lines.push(`  - ${suggestion}`);
      }
    }
  }
  return lines.join('\n');
}
