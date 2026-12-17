/**
 * Deterministic token budget estimator & hard-cap enforcer for mixed EN/RU Markdown/YAML.
 */

export function estimateTokens(text) {
  if (!text) return 0;
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  if (!s) return 0;

  let cyrillic = 0;
  let latin = 0;
  let other = 0;

  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0x0400 && code <= 0x04ff) {
      cyrillic++;
    } else if (code <= 0x007f) {
      latin++;
    } else {
      other++;
    }
  }

  // Conservative upper bound: ~3.5 chars/token Latin, ~2.2 chars/token Cyrillic, ~2.0 other Unicode
  return Math.ceil(cyrillic / 2.2 + latin / 3.5 + other / 2.0);
}

export function enforceBudget(text, maxTokens, { hint } = {}) {
  const str = String(text ?? '');
  const currentTokens = estimateTokens(str);
  if (!maxTokens || maxTokens <= 0 || currentTokens <= maxTokens) {
    return { text: str, tokens: currentTokens, truncated: false };
  }

  const hintText = hint || 'Narrow with section="#anchor" or increase max_tokens.';
  const suffix = `\n[truncated: budget=${maxTokens} tokens. ${hintText}]`;
  const suffixTokens = estimateTokens(suffix);

  if (suffixTokens >= maxTokens) {
    // Hard cap even on very tiny budgets
    let lo = 0;
    let hi = suffix.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (estimateTokens(suffix.slice(0, mid)) <= maxTokens) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    const hardText = suffix.slice(0, lo).trimStart();
    return { text: hardText, tokens: estimateTokens(hardText), truncated: true };
  }

  // Binary search maximum prefix length that fits with suffix
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(str.slice(0, mid) + suffix) <= maxTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  let cut = lo;
  // Prefer snapping back to a newline or space within the last 120 chars if we still keep >= 60% of content
  const searchStart = Math.max(Math.floor(cut * 0.6), cut - 120);
  const lastNewline = str.lastIndexOf('\n', cut);
  if (lastNewline >= searchStart) {
    cut = lastNewline;
  } else {
    const lastSpace = str.lastIndexOf(' ', cut);
    if (lastSpace >= searchStart) {
      cut = lastSpace;
    }
  }

  const finalText = str.slice(0, cut).trimEnd() + suffix;
  return {
    text: finalText,
    tokens: estimateTokens(finalText),
    truncated: true,
  };
}

export function packPointers(items, maxTokens, formatItem = (x) => JSON.stringify(x)) {
  if (!Array.isArray(items) || items.length === 0) {
    return { items: [], omittedCount: 0, tokens: 0, truncated: false };
  }
  if (!maxTokens || maxTokens <= 0) {
    const total = items.reduce((sum, item) => sum + estimateTokens(formatItem(item)), 0);
    return { items: [...items], omittedCount: 0, tokens: total, truncated: false };
  }

  // Reserve a small overhead for truncation hint / wrapper if needed
  const packed = [];
  let usedTokens = 0;

  for (let i = 0; i < items.length; i++) {
    const itemTokens = estimateTokens(formatItem(items[i]));
    const remainingAfter = items.length - (i + 1);
    const reserve = remainingAfter > 0 ? 18 : 0;
    if (usedTokens + itemTokens + reserve <= maxTokens) {
      packed.push(items[i]);
      usedTokens += itemTokens;
    } else if (packed.length === 0 && itemTokens <= maxTokens) {
      packed.push(items[i]);
      usedTokens += itemTokens;
      break;
    } else {
      break;
    }
  }

  const omittedCount = items.length - packed.length;
  return {
    items: packed,
    omittedCount,
    tokens: usedTokens,
    truncated: omittedCount > 0,
  };
}
