/**
 * Minimal, dependency-free YAML parser & serializer for frontmatter and registry.yaml.
 * Supports nested maps, lists, lists of maps, inline arrays/objects, quoted/unquoted
 * strings, booleans, numbers, null, block scalars (| and >), and comments (#).
 */

function stripTrailingComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i).trimEnd();
      }
    }
  }
  return line.trimEnd();
}

function findMappingColon(str) {
  let inSingle = false;
  let inDouble = false;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && inDouble) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && str[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === '[') depthBracket++;
      else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
      else if (ch === '{') depthBrace++;
      else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
      else if (ch === ':' && depthBracket === 0 && depthBrace === 0) {
        const next = str[i + 1];
        if (next === undefined || next === ' ' || next === '\t') {
          return i;
        }
      }
    }
  }
  return -1;
}

function unquoteKey(rawKey) {
  const k = rawKey.trim();
  if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
    return parseScalar(k);
  }
  return k;
}

function splitTopLevel(str, sep = ',') {
  const parts = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\' && inDouble) {
      current += ch + (str[i + 1] ?? '');
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
    } else if (!inSingle && !inDouble) {
      if (ch === '[') depthBracket++;
      else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
      else if (ch === '{') depthBrace++;
      else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);
      if (ch === sep && depthBracket === 0 && depthBrace === 0) {
        parts.push(current.trim());
        current = '';
        continue;
      }
      current += ch;
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) {
    parts.push(current.trim());
  }
  return parts;
}

export function parseScalar(raw) {
  const s = raw.trim();
  if (s === '') return '';
  if (s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;

  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ',').map((item) => parseScalar(item));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const pair of splitTopLevel(inner, ',')) {
      const idx = findMappingColon(pair);
      if (idx !== -1) {
        const key = unquoteKey(pair.slice(0, idx));
        const val = pair.slice(idx + 1).trim();
        obj[key] = parseScalar(val);
      }
    }
    return obj;
  }

  // Numbers (avoid parsing leading-zero strings like "0123" as numbers)
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isSafeInteger(n) || s.includes('.')) {
      return n;
    }
  }

  return s;
}

function preprocessLines(text) {
  const rawLines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const lines = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const match = raw.match(/^(\s*)(.*)$/);
    const indent = match[1].replace(/\t/g, '  ').length;
    const contentRaw = match[2];
    lines.push({
      lineNo: i + 1,
      raw,
      indent,
      content: stripTrailingComment(contentRaw),
      isBlank: stripTrailingComment(contentRaw).trim() === '',
    });
  }
  return lines;
}

function parseBlockScalar(lines, startIdx, parentIndent, style) {
  const isFolded = style.startsWith('>');
  const chompStrip = style.endsWith('-');
  const collected = [];
  let blockIndent = null;
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i];
    if (line.raw.trim() === '') {
      collected.push('');
      i++;
      continue;
    }
    if (line.indent <= parentIndent) {
      break;
    }
    if (blockIndent === null) {
      blockIndent = line.indent;
    }
    collected.push(line.raw.slice(Math.min(blockIndent, line.raw.length)));
    i++;
  }

  let result;
  if (isFolded) {
    result = collected
      .join('\n')
      .replace(/([^\n])\n([^\n])/g, '$1 $2');
  } else {
    result = collected.join('\n');
  }
  if (chompStrip) {
    result = result.replace(/\n+$/, '');
  }
  return { value: result, nextIdx: i };
}

function nextNonBlank(lines, idx) {
  let i = idx;
  while (i < lines.length && lines[i].isBlank) i++;
  return i;
}

function parseNode(lines, startIdx, minIndent) {
  const idx = nextNonBlank(lines, startIdx);
  if (idx >= lines.length || lines[idx].indent < minIndent) {
    return { value: null, nextIdx: idx };
  }
  const line = lines[idx];
  if (line.content === '-' || line.content.startsWith('- ')) {
    return parseSequence(lines, idx, line.indent);
  }
  if (findMappingColon(line.content) !== -1) {
    return parseMapping(lines, idx, line.indent);
  }
  return { value: parseScalar(line.content), nextIdx: idx + 1 };
}

function parseSequence(lines, startIdx, seqIndent) {
  const arr = [];
  let i = startIdx;

  while (i < lines.length) {
    i = nextNonBlank(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    if (line.indent < seqIndent) break;
    if (line.indent > seqIndent) break;
    if (!(line.content === '-' || line.content.startsWith('- '))) break;

    const rest = line.content === '-' ? '' : line.content.slice(2).trimStart();
    const itemContentIndent = line.indent + 2;

    if (rest === '') {
      const nextIdx = nextNonBlank(lines, i + 1);
      if (nextIdx < lines.length && lines[nextIdx].indent > seqIndent) {
        const parsed = parseNode(lines, nextIdx, lines[nextIdx].indent);
        arr.push(parsed.value);
        i = parsed.nextIdx;
      } else {
        arr.push(null);
        i++;
      }
      continue;
    }

    if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
      const parsed = parseBlockScalar(lines, i + 1, seqIndent, rest);
      arr.push(parsed.value);
      i = parsed.nextIdx;
      continue;
    }

    // Inline mapping item in a list: `- slug: orders-api` followed by indented sibling keys
    const colonIdx = findMappingColon(rest);
    if (colonIdx !== -1 && !rest.startsWith('{') && !rest.startsWith('[')) {
      const obj = {};
      const key = unquoteKey(rest.slice(0, colonIdx));
      const valStr = rest.slice(colonIdx + 1).trim();
      if (valStr === '' || valStr === '|' || valStr === '|-' || valStr === '>' || valStr === '>-') {
        if (valStr === '') {
          const nextIdx = nextNonBlank(lines, i + 1);
          if (nextIdx < lines.length && lines[nextIdx].indent > itemContentIndent) {
            const sub = parseNode(lines, nextIdx, lines[nextIdx].indent);
            obj[key] = sub.value;
            i = sub.nextIdx;
          } else {
            obj[key] = null;
            i++;
          }
        } else {
          const sub = parseBlockScalar(lines, i + 1, itemContentIndent, valStr);
          obj[key] = sub.value;
          i = sub.nextIdx;
        }
      } else {
        obj[key] = parseScalar(valStr);
        i++;
      }

      // Parse remaining keys belonging to this list-item object
      while (i < lines.length) {
        const nextIdx = nextNonBlank(lines, i);
        if (nextIdx >= lines.length) {
          i = nextIdx;
          break;
        }
        const subLine = lines[nextIdx];
        if (subLine.indent < itemContentIndent) {
          i = nextIdx;
          break;
        }
        if (subLine.indent === seqIndent && (subLine.content === '-' || subLine.content.startsWith('- '))) {
          i = nextIdx;
          break;
        }
        const subMap = parseMapping(lines, nextIdx, subLine.indent);
        Object.assign(obj, subMap.value);
        i = subMap.nextIdx;
        break;
      }
      arr.push(obj);
      continue;
    }

    // Plain scalar or inline array/object sequence item
    arr.push(parseScalar(rest));
    i++;
  }

  return { value: arr, nextIdx: i };
}

function parseMapping(lines, startIdx, mapIndent) {
  const obj = {};
  let i = startIdx;

  while (i < lines.length) {
    i = nextNonBlank(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    if (line.indent < mapIndent) break;
    if (line.indent > mapIndent) break;
    if (line.content === '-' || line.content.startsWith('- ')) break;

    const colonIdx = findMappingColon(line.content);
    if (colonIdx === -1) {
      i++;
      continue;
    }

    const key = unquoteKey(line.content.slice(0, colonIdx));
    const valStr = line.content.slice(colonIdx + 1).trim();

    if (valStr === '|' || valStr === '|-' || valStr === '>' || valStr === '>-') {
      const parsed = parseBlockScalar(lines, i + 1, mapIndent, valStr);
      obj[key] = parsed.value;
      i = parsed.nextIdx;
    } else if (valStr === '') {
      const nextIdx = nextNonBlank(lines, i + 1);
      if (nextIdx < lines.length) {
        const nextLine = lines[nextIdx];
        // Allow YAML sequence indented at same level as key (standard YAML style)
        if (nextLine.indent > mapIndent || (nextLine.indent === mapIndent && (nextLine.content === '-' || nextLine.content.startsWith('- ')))) {
          const parsed = parseNode(lines, nextIdx, nextLine.indent);
          obj[key] = parsed.value;
          i = parsed.nextIdx;
        } else {
          obj[key] = null;
          i++;
        }
      } else {
        obj[key] = null;
        i++;
      }
    } else {
      obj[key] = parseScalar(valStr);
      i++;
    }
  }

  return { value: obj, nextIdx: i };
}

export function parseYaml(text) {
  if (!text || typeof text !== 'string') return {};
  const lines = preprocessLines(text);
  const firstIdx = nextNonBlank(lines, 0);
  if (firstIdx >= lines.length) return {};
  const { value } = parseNode(lines, firstIdx, lines[firstIdx].indent);
  return value ?? {};
}

function needsQuotes(str) {
  if (str === '') return true;
  if (/^\s|\s$/.test(str)) return true;
  if (/^(true|false|null|~|yes|no|on|off)$/i.test(str)) return true;
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(str)) return true;
  if (/[:#\[\]{},&*!?|>'"%@`\\\n\r]/.test(str)) return true;
  if (str.startsWith('- ') || str === '-') return true;
  return false;
}

function formatScalar(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  const str = String(val);
  if (needsQuotes(str)) {
    return JSON.stringify(str);
  }
  return str;
}

function formatKey(key) {
  const s = String(key);
  if (/^[A-Za-z0-9_.-]+$/.test(s)) return s;
  return JSON.stringify(s);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isScalar(v) {
  return v === null || v === undefined || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function serializeValue(val, indent = 0) {
  const pad = ' '.repeat(indent);

  if (isScalar(val)) {
    return formatScalar(val);
  }

  if (Array.isArray(val)) {
    if (val.length === 0) return '[]';
    // Inline short primitive arrays when single-line and compact
    if (val.every(isScalar)) {
      const inline = `[${val.map(formatScalar).join(', ')}]`;
      if (inline.length <= 72 && !inline.includes('\n')) {
        return inline;
      }
    }
    const out = [];
    for (const item of val) {
      if (isScalar(item)) {
        out.push(`${pad}- ${formatScalar(item)}`);
      } else if (isPlainObject(item)) {
        const entries = Object.entries(item).filter(([, v]) => v !== undefined);
        if (entries.length === 0) {
          out.push(`${pad}- {}`);
        } else {
          entries.forEach(([k, v], idx) => {
            const prefix = idx === 0 ? `${pad}- ` : `${pad}  `;
            out.push(serializeKeyValue(k, v, indent + 2, prefix));
          });
        }
      } else if (Array.isArray(item)) {
        if (item.length === 0) {
          out.push(`${pad}- []`);
        } else {
          out.push(`${pad}-`);
          out.push(serializeValue(item, indent + 2));
        }
      }
    }
    return out.join('\n');
  }

  if (isPlainObject(val)) {
    const entries = Object.entries(val).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return '{}';
    return entries.map(([k, v]) => serializeKeyValue(k, v, indent, pad)).join('\n');
  }

  return formatScalar(String(val));
}

function serializeKeyValue(key, val, indent, prefix) {
  const fk = formatKey(key);
  if (isScalar(val)) {
    return `${prefix}${fk}: ${formatScalar(val)}`;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return `${prefix}${fk}: []`;
    if (val.every(isScalar)) {
      const inline = `[${val.map(formatScalar).join(', ')}]`;
      if (inline.length <= 72 && !inline.includes('\n')) {
        return `${prefix}${fk}: ${inline}`;
      }
    }
    return `${prefix}${fk}:\n${serializeValue(val, indent + 2)}`;
  }
  if (isPlainObject(val)) {
    const entries = Object.entries(val).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return `${prefix}${fk}: {}`;
    return `${prefix}${fk}:\n${serializeValue(val, indent + 2)}`;
  }
  return `${prefix}${fk}: ${formatScalar(val)}`;
}

export function stringifyYaml(data) {
  if (data === null || data === undefined) return '';
  return serializeValue(data, 0) + '\n';
}

export function parseFrontmatter(markdown) {
  const normalized = String(markdown ?? '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) {
    return { data: {}, body: normalized, hasFrontmatter: false };
  }
  const yamlText = match[1];
  const body = normalized.slice(match[0].length);
  const data = parseYaml(yamlText);
  return {
    data: isPlainObject(data) ? data : {},
    body,
    hasFrontmatter: true,
  };
}

export function serializeFrontmatter(data, body = '') {
  const yaml = stringifyYaml(data).trimEnd();
  const cleanBody = String(body ?? '').replace(/^\n+/, '');
  if (!cleanBody) {
    return `---\n${yaml}\n---\n`;
  }
  return `---\n${yaml}\n---\n\n${cleanBody.endsWith('\n') ? cleanBody : cleanBody + '\n'}`;
}
