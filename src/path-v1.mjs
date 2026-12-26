import path from 'node:path';

export function normalizeFilePath(filePath) {
  let value = String(filePath ?? '').replace(/\\/g, '/');
  value = value.replace(/^\.\/+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
  return value;
}

function normalizePattern(pattern) {
  let value = String(pattern ?? '').trim().replace(/\\/g, '/');
  if (!value) return '';
  value = value.replace(/^\.\/+/, '');
  // A leading slash anchors the pattern at the repository root. All patterns
  // are root-relative here, so the slash is only notation.
  value = value.replace(/^\/+/, '');
  if (value.endsWith('/')) value += '**';
  return value;
}

function expandBraces(pattern, limit = 64) {
  const open = pattern.indexOf('{');
  if (open === -1) return [pattern];

  let depth = 0;
  let close = -1;
  const commas = [];
  for (let i = open + 1; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      if (depth === 0) {
        close = i;
        break;
      }
      depth--;
    } else if (ch === ',' && depth === 0) {
      commas.push(i);
    }
  }

  // Braces without a top-level comma are literal characters, not a choice.
  if (close === -1 || commas.length === 0) return [pattern];

  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const alternatives = [];
  let start = open + 1;
  for (const comma of [...commas, close]) {
    alternatives.push(pattern.slice(start, comma));
    start = comma + 1;
  }

  const results = [];
  for (const alternative of alternatives) {
    for (const tail of expandBraces(prefix + alternative + suffix, limit)) {
      results.push(tail);
      if (results.length >= limit) return results;
    }
  }
  return results;
}

function escapeRegex(ch) {
  return /[.+^${}()|\\]/.test(ch) ? `\\${ch}` : ch;
}

function tokenize(pattern) {
  const tokens = [];

  const mergeGlobstars = (prev, next) => {
    // `**` and `**/` are idempotent when adjacent. `(?:.*/)?` repeated or
    // combined with `.*` is still a single `.*` / `(?:.*/)?` respectively,
    // so collapsing them removes overlapping quantifiers entirely.
    if (prev.type === 'globstar' || next.type === 'globstar') {
      prev.type = 'globstar';
    }
    return prev;
  };

  const push = (token) => {
    const prev = tokens[tokens.length - 1];
    if (prev) {
      if (prev.type === 'star' && token.type === 'star') return;
      if (
        (prev.type === 'globstar' || prev.type === 'globstarDir') &&
        (token.type === 'globstar' || token.type === 'globstarDir')
      ) {
        mergeGlobstars(prev, token);
        return;
      }
    }
    tokens.push(token);
  };

  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];

    if (ch === '*') {
      let stars = 1;
      while (pattern[i + stars] === '*') stars++;
      if (stars >= 2) {
        if (pattern[i + stars] === '/') {
          push({ type: 'globstarDir' });
          i += stars + 1;
        } else {
          push({ type: 'globstar' });
          i += stars;
        }
      } else {
        push({ type: 'star' });
        i++;
      }
      continue;
    }

    if (ch === '?') {
      push({ type: 'any' });
      i++;
      continue;
    }

    if (ch === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close === -1) {
        push({ type: 'literal', value: '[' });
        i++;
        continue;
      }
      let body = pattern.slice(i + 1, close);
      if (body.startsWith('!')) body = `^${body.slice(1)}`;
      const negative = body.startsWith('^');
      const ranges = [];
      for (let j = Number(negative); j < body.length; j++) {
        const first = body[j];
        const last = body[j+1] === '-' && j+2 < body.length ? body[j+=2] : first;
        if (first > last) throw new Error('Invalid range');
        ranges.push([first,last]);
      }
      push({ type: 'class', negative, ranges });
      i = close + 1;
      continue;
    }

    push({ type: 'literal', value: ch });
    i++;
  }

  return tokens;
}

function tokensToRegExpSource(tokens) {
  let source = '';
  for (const token of tokens) {
    switch (token.type) {
      case 'star':
        source += '[^/]*';
        break;
      case 'globstar':
        source += '.*';
        break;
      case 'globstarDir':
        source += '(?:.*/)?';
        break;
      case 'any':
        source += '[^/]';
        break;
      case 'class':
        source += '(?!/)[' + (token.negative ? '^' : '') + token.ranges.map(range =>
          range.map(c => '\\u' + c.charCodeAt(0).toString(16).padStart(4,'0')).join('-')).join('') + ']';
        break;
      default:
        source += escapeRegex(token.value);
    }
  }
  return source;
}

function singleGlobToRegExp(pattern) {
  return new RegExp(`^${tokensToRegExpSource(tokenize(pattern))}$`);
}

export function globToRegExp(pattern) {
  const norm = normalizePattern(pattern);
  const variants = expandBraces(norm);
  const sources = variants.map((variant) => singleGlobToRegExp(variant).source);
  return new RegExp(sources.length === 1 ? sources[0] : `^(?:${sources.map((s) => s.slice(1, -1)).join('|')})$`);
}

/**
 * Linear-time / memoized glob matcher. Each (token, file offset) state is
 * visited at most once, so repeated `*` / `**` wildcards cannot trigger
 * catastrophic regex backtracking.
 */
function matchSingleTokens(tokens, file) {
  const width = file.length + 1;
  const seen = new Uint8Array((tokens.length + 1) * width);
  const stack = [0, 0];

  while (stack.length > 0) {
    const s = stack.pop();
    const p = stack.pop();
    if (p === tokens.length && s === file.length) return true;

    const state = p * width + s;
    if (seen[state]) continue;
    seen[state] = 1;

    if (p >= tokens.length) continue;
    const token = tokens[p];

    switch (token.type) {
      case 'literal':
        if (s < file.length && file[s] === token.value) {
          stack.push(p + 1, s + 1);
        }
        break;
      case 'any':
        if (s < file.length && file[s] !== '/') {
          stack.push(p + 1, s + 1);
        }
        break;
      case 'class':
        if (s < file.length && file[s] !== '/' && token.ranges.some(([a,b]) => a <= file[s] && file[s] <= b) !== token.negative) {
          stack.push(p + 1, s + 1);
        }
        break;
      case 'star':
        stack.push(p + 1, s);
        if (s < file.length && file[s] !== '/') {
          stack.push(p, s + 1);
        }
        break;
      case 'globstar':
        stack.push(p + 1, s);
        if (s < file.length) {
          stack.push(p, s + 1);
        }
        break;
      case 'globstarDir':
        // `(?:.*/)?` can only end at the start of a path segment.
        if (s === 0 || file[s - 1] === '/') {
          stack.push(p + 1, s);
        }
        if (s < file.length) {
          stack.push(p, s + 1);
        }
        break;
      default:
        break;
    }
  }

  return false;
}

function matchSingle(file, variant) {
  return matchSingleTokens(tokenize(variant), file);
}

export function matchGlob(filePath, pattern) {
  const file = normalizeFilePath(filePath);
  const pat = normalizePattern(pattern);
  if (!file || !pat) return false;

  const variants = expandBraces(pat);

  // Patterns without a slash match the basename at any depth, like .gitignore.
  if (!pat.includes('/') && !/^[\\/]/.test(String(pattern).trim())) {
    const base = path.posix.basename(file);
    return variants.some((variant) => matchSingle(file, variant) || matchSingle(base, variant));
  }

  // `dir/**` also covers the directory path itself.
  if (pat.endsWith('/**')) {
    const prefix = pat.slice(0, -3);
    if (!/[*?[\]{}]/.test(prefix) && (file === prefix || file.startsWith(`${prefix}/`))) {
      return true;
    }
  }

  return variants.some((variant) => matchSingle(file, variant));
}

export function validateRule(pattern) {
  const pat = normalizePattern(pattern);
  if (!pat || pat.length > 1024 || /(^|\/)\.\.(\/|$)|^!|\0/.test(pat)) return 'unsupported_pattern';
  const plain = pat.replace(/\[!?[^\[\]\/]+\]/g, '');
  if (/[\[\]]/.test(plain) || /[{}]/.test(plain.replace(/\{[^{}]+,[^{}]+\}/g, ''))) {
    return 'invalid_pattern';
  }
  const variants = expandBraces(pat, 65);
  if (variants.length > 64) return 'expansion_limit';
  try {
    for (const variant of variants) tokenize(variant);
  } catch {
    return 'invalid_pattern';
  }
  return null;
}

export function compareRules(files, patterns, legacy) {
  const changes = [];
  for (const pattern of patterns) {
    const error = validateRule(pattern);
    if (error) {
      changes.push({ pattern, error });
      continue;
    }
    for (const file of files) {
      const before = legacy(file, pattern);
      const after = matchGlob(file, pattern);
      if (before !== after) changes.push({ pattern, file, before, after });
    }
  }
  return changes;
}
