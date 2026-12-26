import {record} from './metrics.mjs';
import { captureNote } from './capture.mjs';
import { getPaths } from './config.mjs';
import { ensureFreshIndex, openIndex, syncIndex } from './index.mjs';
import { loadRegistry } from './registry.mjs';
import { readNote, routeContext, searchNotes } from './search.mjs';
import { embedVault, hasIndexedVectors, queryVectorCandidates } from './vectors.mjs';
import { gcCbmCache } from './gc.mjs';

const SERVER_INFO = {
  name: 'local-kb',
  version: '0.1.0',
};

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

export const MCP_TOOLS = [
  {
    name: 'kb_route',
    description: 'L0 project catalog with cbm_project, freshness, and optional top-3 note pointers.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional topic or task query' },
        project: { type: 'string', description: 'Optional project slug filter' },
        max_tokens: { type: 'integer', description: 'Token budget cap (default 450)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'kb_search',
    description: 'Search KB notes; returns compact ranked pointers (uri, gist, score, freshness).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (EN/RU supported)' },
        project: { type: 'string', description: 'Filter by project slug' },
        kind: { type: 'string', enum: ['project', 'contract', 'adr', 'gotcha'], description: 'Filter by note kind' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Filter by tags' },
        limit: { type: 'integer', description: 'Max results (default 10)' },
        max_tokens: { type: 'integer', description: 'Token budget cap (default 600)' },
        files: {type:'array',items:{type:'string'}}, legacy:{type:'boolean'},
        hybrid: { type: 'boolean', description: 'Force sqlite-vec RRF hybrid search on/off (default: auto when FTS5 has <2 hits)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'kb_read',
    description: 'Read a KB note as card, compact capsule, or specific #section.',
    inputSchema: {
      type: 'object',
      required: ['uri'],
      properties: {
        uri: { type: 'string', description: 'Note URI (e.g. kb://projects/orders-api or projects/orders-api#anchor)' },
        section: { type: 'string', description: 'Optional heading anchor to read' },
        format: { type: 'string', enum: ['card', 'capsule', 'section'], description: 'Output format (default card)' },
        max_tokens: { type: 'integer', description: 'Token budget cap (default 1200)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'kb_capture',
    description: 'Create or update a concise KB note with /no-prose linting and git commit pinning.',
    inputSchema: {
      type: 'object',
      required: ['kind', 'title', 'body'],
      properties: {
        kind: { type: 'string', enum: ['project', 'contract', 'adr', 'gotcha'] },
        slug: { type: 'string', description: 'Filename slug (auto-generated from title if omitted)' },
        title: { type: 'string' },
        summary: { type: 'string', description: 'One-line summary (<= 240 chars); defaults to `lesson` for gotchas' },
        cue: { type: 'string', description: 'Gotcha trigger/situation when this applies (required for gotcha, <= 240 chars)' },
        lesson: { type: 'string', description: 'Gotcha actionable rule; satisfies summary when summary is omitted' },
        evidence: { type: 'string', description: 'Gotcha observable proof: error, log, commit SHA, command, or file:line (required, <= 400 chars)' },
        body: { type: 'string', description: 'Concise Markdown body (no code dumps)' },
        projects: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        watched_paths: {
          type: 'object',
          additionalProperties: { type: 'array', items: { type: 'string' } },
          description: 'Map of project slug -> watched path globs for drift detection',
        },
        supersedes: { type: 'array', items: { type: 'string' } },
        update: { type: 'boolean', description: 'Allow updating existing note at same slug' },
        force: { type: 'boolean', description: 'Bypass /no-prose rejection' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'kb_sync',
    description: 'Incremental KB sync, optional sqlite-vec embed, git HEAD drift check, catalog write, or CBM GC.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['incremental', 'status', 'gc_cbm', 'embed'], description: 'Sync mode (default incremental)' },
        dry_run: { type: 'boolean', description: 'Dry-run for gc_cbm mode (default true)' },
        embed: { type: 'boolean', description: 'Also incrementally update sqlite-vec embeddings' },
        write_catalog: { type: 'boolean', description: 'Regenerate catalog.md atomically' },
        discover: { type: 'boolean', description: 'Discover new canonical repos under discovery.roots' },
        force: { type: 'boolean', description: 'Force full re-index / re-embed' },
      },
      additionalProperties: false,
    },
  },
];

async function executeTool(name, args = {}, ctx) {
  const { vaultDir, cacheDir, cbmCacheDir } = ctx;

  if (name === 'kb_route') {
    ensureFreshIndex(vaultDir, cacheDir);
    const db = openIndex(cacheDir);
    try {
      const registry = loadRegistry(vaultDir);
      const res = routeContext(db, registry, {
        query: args.query || '',
        project: args.project || '',
        max_tokens: args.max_tokens || 450,
      });
      return { isError: false, text: res.text, data: res };
    } finally {
      db.close();
    }
  }

  if (name === 'kb_search') {
    ensureFreshIndex(vaultDir, cacheDir);
    const db = openIndex(cacheDir);
    try {
      const registry = loadRegistry(vaultDir);
      const query = args.query || '';
      const baseOpts = {
        query,
        project: args.project || '',
        kind: args.kind || '',
        files:args.files ?? [], legacy:args.legacy === true,
        tags: args.tags || [],
        limit: args.limit || 10,
        max_tokens: args.max_tokens || 600,
      };
      const vectorsAvailable = Boolean(query) && hasIndexedVectors(db);

      // Fast lexical pass first when hybrid is auto (omitted) or false -> keeps RSS ~52 MB & latency <3ms
      if (args.hybrid !== true) {
        const lexRes = searchNotes(db, registry, baseOpts);
        if (args.hybrid === false || !vectorsAvailable || (lexRes.results?.length || 0) >= 2) {
          record(db,lexRes.results.length?"search":"empty");
          return { isError: false, text: lexRes.text, data: lexRes };
        }
      }

      // Escalate to sqlite-vec + ONNX RRF when forced (hybrid:true) or FTS5 returned <2 hits
      let vectorScorer = null;
      if (vectorsAvailable) {
        try {
          const vecHits = await queryVectorCandidates(cacheDir, query, { limit: Math.max((args.limit || 10) * 3, 20) });
          if (vecHits.length > 0) {
            vectorScorer = { score: () => vecHits };
          }
        } catch {
          // Graceful fallback to lexical FTS5
        }
      }
      const res = searchNotes(db, registry, { ...baseOpts, vectorScorer });
      record(db,res.results.length?"search":"empty");
      return { isError: false, text: res.text, data: res };
    } finally {
      db.close();
    }
  }

  if (name === 'kb_read') {
    if (!args.uri) {
      return { isError: true, text: 'Error: Missing required parameter "uri".' };
    }
    ensureFreshIndex(vaultDir, cacheDir);
    const db = openIndex(cacheDir);
    try {
      const registry = loadRegistry(vaultDir);
      const res = readNote(db, registry, {
        uri: args.uri,
        section: args.section || '',
        format: args.format || 'card',
        max_tokens: args.max_tokens || 1200,
      });
      record(db,res.found?"read":"empty",args.uri);
      return { isError: !res.found, text: res.text, data: res };
    } finally {
      db.close();
    }
  }

  if (name === 'kb_capture') {
    const res = captureNote(vaultDir, cacheDir, args);
    if (!res.ok) {
      const reasons = (res.errors || []).map((e) => `- [${e.code}] ${e.message}`).join('\n');
      return {
        isError: true,
        text: `Capture rejected:\n${reasons}`,
        data: res,
      };
    }
    const commitsStr = Object.entries(res.verified_commits || {})
      .map(([p, sha]) => `${p}@${sha}`)
      .join(', ');
    const warnStr =
      res.warnings?.length > 0
        ? `\nWarnings:\n${res.warnings.map((w) => `- [${w.code}] ${w.message}`).join('\n')}`
        : '';
    return {
      isError: false,
      text: `Captured ${res.uri} (${res.abs_path})${commitsStr ? ` | pinned: ${commitsStr}` : ''}${warnStr}`,
      data: res,
    };
  }

  if (name === 'kb_sync') {
    const mode = args.mode || 'incremental';
    if (mode === 'gc_cbm') {
      const registry = loadRegistry(vaultDir);
      const apply = args.dry_run === false;
      const gcRes = gcCbmCache(registry, { cbmCacheDir, apply });
      const text = `CBM GC [${apply ? 'APPLY' : 'DRY-RUN'}]: kept=${gcRes.kept.length}, junk=${gcRes.junk.length}, deleted=${gcRes.deleted.length}, reclaimed=${gcRes.reclaimed_bytes} B, auto_index=${gcRes.auto_index}`;
      return { isError: false, text, data: gcRes };
    }

    const res = syncIndex(vaultDir, cacheDir, {
      writeCatalog: Boolean(args.write_catalog),
      discover: Boolean(args.discover),
      force: Boolean(args.force),
    });
    const lines = [
      `Synced vault (${res.duration_ms}ms): indexed=${res.indexed}, unchanged=${res.unchanged}, deleted=${res.deleted}, total=${res.total_docs}`,
    ];
    if (mode === 'embed' || args.embed) {
      const emb = await embedVault(cacheDir, { force: Boolean(args.force) });
      res.embed = emb;
      if (emb.ok) {
        lines.push(`Vectors (${emb.duration_ms}ms): embedded=${emb.embedded}, unchanged=${emb.unchanged}, deleted=${emb.deleted}, model=${emb.model}`);
      } else {
        lines.push(`Vectors skipped: ${emb.error}`);
      }
    }
    if (res.drifted_docs.length > 0) {
      lines.push(`Drifted docs (${res.drifted_docs.length}):`);
      for (const d of res.drifted_docs) {
        lines.push(`- ${d.uri}: ${d.freshness}`);
      }
    }
    if (res.discovered.length > 0) {
      lines.push(`Discovered canonical repos (${res.discovered.length}):`);
      for (const r of res.discovered) {
        lines.push(`- ${r.slug}: ${r.root_path} (cbm=${r.cbm_project})`);
      }
    }
    if (res.catalog_written) {
      lines.push(`Catalog written: ${res.catalog_written}`);
    }
    return { isError: false, text: lines.join('\n'), data: res };
  }

  return null;
}

export async function handleJsonRpcMessage(msg, ctx) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
    return {
      jsonrpc: '2.0',
      id: msg?.id ?? null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const method = msg.method;

  // Notifications have no id and require no response
  if (!hasId) {
    return null;
  }

  if (method === 'initialize') {
    const clientVersion = msg.params?.protocolVersion || DEFAULT_PROTOCOL_VERSION;
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: clientVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'ping') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {},
    };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: MCP_TOOLS,
      },
    };
  }

  if (method === 'tools/call') {
    const toolName = msg.params?.name;
    const toolArgs = msg.params?.arguments || {};
    if (!toolName || typeof toolName !== 'string') {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: 'Invalid params: missing tool name' },
      };
    }

    try {
      const outcome = await executeTool(toolName, toolArgs, ctx);
      if (outcome === null) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
      }
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: outcome.text }],
          isError: Boolean(outcome.isError),
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: `Tool error (${toolName}): ${err.message}` }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

export function startMcpServer(options = {}) {
  const paths = getPaths({
    vaultDir: options.vaultDir,
    cacheDir: options.cacheDir,
    cbmCacheDir: options.cbmCacheDir,
  });
  const stdin = options.stdin || process.stdin;
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;

  const ctx = {
    vaultDir: paths.vaultDir,
    cacheDir: paths.cacheDir,
    cbmCacheDir: paths.cbmCacheDir,
  };

  let buffer = '';

  function writeJson(obj) {
    stdout.write(JSON.stringify(obj) + '\n');
  }

  async function processLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      stderr.write(`[local-kb mcp] JSON parse error: ${err.message}\n`);
      writeJson({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const response = await handleJsonRpcMessage(msg, ctx);
    if (response) {
      writeJson(response);
    }
  }

  let chain = Promise.resolve();
  function enqueueLine(line) {
    chain = chain.then(() => processLine(line)).catch((err) => {
      stderr.write(`[local-kb mcp] internal error: ${err.message}\n`);
    });
  }

  return new Promise((resolve) => {
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk) => {
      buffer += chunk;
      let nlIdx;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        enqueueLine(line);
      }
    });
    stdin.on('end', () => {
      if (buffer.trim()) {
        enqueueLine(buffer);
        buffer = '';
      }
      chain.then(() => resolve(0));
    });
    stdin.on('error', (err) => {
      stderr.write(`[local-kb mcp] stdin error: ${err.message}\n`);
      resolve(1);
    });
  });
}
