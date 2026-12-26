import {pathToFileURL} from 'node:url';
import {federatedSearch} from './federation.mjs';
import {proposal} from './review.mjs';
import {record,metrics} from './metrics.mjs';
import {importEvidence} from './context.mjs';
import { reviewNote } from './reconcile.mjs';
import { compareRules } from './path-v1.mjs';
import { matchGlob } from './drift.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { captureNote } from './capture.mjs';
import { expandHome, getPaths } from './config.mjs';
import { gcCbmCache } from './gc.mjs';
import { ensureFreshIndex, openIndex, scanVaultFiles, syncIndex } from './index.mjs';
import { initVault } from './init.mjs';
import { startMcpServer } from './mcp.mjs';
import { lintNote } from './noprose.mjs';
import { parseNote } from './parser.mjs';
import { createDefaultProbeSpec, formatProbeMarkdown, runProbe } from './probe.mjs';
import {
  computeCbmProjectName,
  getGitIdentity,
  isCanonicalRepo,
  loadRegistry,
  safeRealpath,
  saveRegistry,
} from './registry.mjs';
import { readNote, routeContext, extendedSearch } from './search.mjs';
import { embedVault, hasIndexedVectors, queryVectorCandidates } from './vectors.mjs';

const HELP_TEXT = `local-kb (kb) — Local multi-repo context & knowledge base CLI

Usage:
  kb reconcile <uri> --project <slug> [--diff]
  kb verify <uri> --project <slug> --expected-head <sha> --expected-hash <sha256>
  kb compare-paths <pattern> <file>...
  kb init [dir] [--force] [--json]
  kb route [query] [--project <slug>] [--max-tokens N] [--json]
  kb search [query] [--project <slug>] [--kind project|contract|adr|gotcha]
            [--tags a,b] [--limit N] [--max-tokens N] [--hybrid] [--json]
  kb read <uri> [--section <anchor>] [--format card|capsule|section]
          [--max-tokens N] [--json]
  kb capture --kind <kind> --title <title> [--summary <summary>]
             (--body <markdown> | --body-file <file>)
             [--cue <trigger>] [--lesson <rule>] [--evidence <proof>]
             [--slug <slug>] [--projects p1,p2] [--tags t1,t2]
             [--claim-id id] [--scope scope] [--owner owner] [--watched proj:glob]... [--supersedes id1,id2]
             [--update] [--force] [--json]
  kb add <repo-path> [--slug <slug>] [--name <name>] [--summary <text>]
         [--tags a,b] [--no-card] [--json]
  kb embed [--force] [--json]
  kb sync [--write-catalog] [--discover] [--embed] [--gc-cbm] [--apply] [--force] [--json]
  kb gc [--cbm] [--apply] [--dry-run] [--include-non-canonical] [--json]
  kb lint [file] [--json]        (alias: kb check)
  kb import-report <finding.json>
  kb proposal <proposal.json> [--apply]
  kb metrics [--since-ms <epoch>] [--clear]
  kb federate <sources.json> <query>
  kb probe [--spec <file>] [--init <file>] [--json]
  kb mcp

Global options:
  --vault <dir>      Override KB_VAULT_DIR (default: ~/kb-vault)
  --cache <dir>      Override KB_CACHE_DIR (default: ~/.cache/local-kb)
  --cbm-cache <dir>  Override CBM_CACHE_DIR (default: ~/.cache/codebase-memory-mcp)
  --json             Machine-readable JSON output
  -h, --help         Show this help
`;

const VALUE_FLAGS = new Set([
  'project',
  'projects',
  'kind',
  'tags',
  'limit',
  'max-tokens',
  'section',
  'format',
  'artifact', 'files', 'since-ms', 'slug',
  'name',
  'title',
  'summary',
  'cue',
  'lesson',
  'evidence',
  'body',
  'body-file',
  'watched',
  'supersedes', 'claim-id', 'scope', 'owner', 'expected-head', 'expected-hash',
  'status',
  'spec',
  'init',
  'vault',
  'cache',
  'cbm-cache',
]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      flags.version = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      let key;
      let val;
      if (eqIdx !== -1) {
        key = arg.slice(2, eqIdx);
        val = arg.slice(eqIdx + 1);
      } else {
        key = arg.slice(2);
        if (VALUE_FLAGS.has(key) && i + 1 < argv.length) {
          val = argv[++i];
        } else {
          val = true;
        }
      }
      if (key === 'watched') {
        if (!Array.isArray(flags.watched)) flags.watched = [];
        flags.watched.push(val);
      } else {
        flags[key] = val;
      }
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, flags };
}

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function parseWatchedFlags(watchedList) {
  const map = {};
  if (!Array.isArray(watchedList)) return map;
  for (const item of watchedList) {
    const idx = String(item).indexOf(':');
    if (idx === -1) continue;
    const proj = item.slice(0, idx).trim();
    const glob = item.slice(idx + 1).trim();
    if (!proj || !glob) continue;
    if (!map[proj]) map[proj] = [];
    map[proj].push(glob);
  }
  return map;
}

export async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const writeOut = (s) => stdout.write(String(s).endsWith('\n') ? String(s) : `${s}\n`);
  const writeErr = (s) => stderr.write(String(s).endsWith('\n') ? String(s) : `${s}\n`);

  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0];

  if (flags.version && !cmd) {
    writeOut('local-kb 0.1.0');
    return 0;
  }

  if (flags.help || !cmd) {
    writeOut(HELP_TEXT);
    return cmd ? 0 : 0;
  }

  if (cmd === 'compare-paths') {
    const [, pattern, ...files] = positionals;
    if (!pattern || !files.length) {
      writeErr('Usage: kb compare-paths <pattern> <file>...');
      return 2;
    }
    const changes = compareRules(files, [pattern], matchGlob);
    writeOut(JSON.stringify(changes));
    return changes.some(change => change.error) ? 2 : 0;
  }

  const paths = getPaths({
    vaultDir: typeof flags.vault === 'string' ? flags.vault : undefined,
    cacheDir: typeof flags.cache === 'string' ? flags.cache : undefined,
    cbmCacheDir: typeof flags['cbm-cache'] === 'string' ? flags['cbm-cache'] : undefined,
  });

  if (cmd === 'federate') {
    writeOut(JSON.stringify(federatedSearch(positionals[1],paths.cacheDir,positionals.slice(2).join(' '))));
    return 0;
  }
  if (cmd === 'proposal') {
    if (fs.statSync(positionals[1]).size>1048576) throw new Error('Proposal too large');
    writeOut(JSON.stringify(proposal(paths,JSON.parse(fs.readFileSync(positionals[1],'utf8')),flags.apply===true)));
    return 0;
  }
  if (cmd === 'metrics') {
    const db=openIndex(paths.cacheDir);
    try {writeOut(JSON.stringify(metrics(db,Number(flags['since-ms']||0),flags.clear===true)));return 0;}
    finally {db.close();}
  }
  if (cmd === 'import-report') {
    const db = openIndex(paths.cacheDir);
    try {
      if (fs.statSync(positionals[1]).size > 1048576) throw new Error('Report too large');
      const count = importEvidence(db,loadRegistry(paths.vaultDir),JSON.parse(fs.readFileSync(positionals[1],'utf8')));
      writeOut(JSON.stringify({count}));
      return 0;
    } finally { db.close(); }
  }

  if (cmd === 'reconcile' || cmd === 'verify') {
    try {
      const result = reviewNote(paths, positionals[1], flags, cmd === 'verify');
      writeOut(JSON.stringify(result, null, 2));
      return 0;
    } catch (error) {
      writeErr(error.message);
      return 2;
    }
  }

  if (cmd === 'mcp') {
    return startMcpServer({
      vaultDir: paths.vaultDir,
      cacheDir: paths.cacheDir,
      cbmCacheDir: paths.cbmCacheDir,
      stdin: io.stdin || process.stdin,
      stdout,
      stderr,
    });
  }

  if (cmd === 'init') {
    const target = positionals[1] ? expandHome(positionals[1]) : paths.vaultDir;
    const res = initVault(target, { force: Boolean(flags.force) });
    if (flags.json) {
      writeOut(JSON.stringify(res, null, 2));
    } else {
      writeOut(`Initialized vault at ${res.vault_dir}`);
      for (const relPath of res.created) {
        writeOut(`  created  ${relPath}`);
      }
      for (const relPath of res.skipped) {
        writeOut(`  skipped  ${relPath} (already exists; use --force to overwrite starter files)`);
      }
      writeOut('Next:');
      const quotedVault = shellQuote(res.vault_dir);
      writeOut(`  KB_VAULT_DIR=${quotedVault} kb sync`);
      writeOut(`  KB_VAULT_DIR=${quotedVault} kb route`);
      writeOut(`  KB_VAULT_DIR=${quotedVault} kb lint`);
    }
    return 0;
  }

  if (cmd === 'route') {
    const query = positionals.slice(1).join(' ').trim();
    ensureFreshIndex(paths.vaultDir, paths.cacheDir);
    const db = openIndex(paths.cacheDir);
    try {
      const registry = loadRegistry(paths.vaultDir);
      const res = routeContext(db, registry, {
        query,
        project: typeof flags.project === 'string' ? flags.project : '',
        max_tokens: flags['max-tokens'] ? Number(flags['max-tokens']) : 450,
      });
      writeOut(flags.json ? JSON.stringify(res, null, 2) : res.text);
      return 0;
    } finally {
      db.close();
    }
  }

  if (cmd === 'search') {
    const query = positionals.slice(1).join(' ').trim();
    ensureFreshIndex(paths.vaultDir, paths.cacheDir);
    const db = openIndex(paths.cacheDir);
    try {
      const registry = loadRegistry(paths.vaultDir);
      const limit = flags.limit ? Number(flags.limit) : 10;
      let vectorScorer = null;
      if ((flags.hybrid || process.env.KB_HYBRID === '1') && query && hasIndexedVectors(db)) {
        const vecHits = await queryVectorCandidates(paths.cacheDir, query, { limit: Math.max(limit * 3, 20) });
        if (vecHits.length > 0) {
          vectorScorer = { score: () => vecHits };
        }
      }
      const adapters={};
      const directory=process.env.KB_ADAPTERS_DIR;
      if(directory && path.isAbsolute(directory)) {
        if(flags.graph) adapters.graph=async (project,query)=>{
          const {createCbmClient}=await import(pathToFileURL(path.join(directory,'cbm-client.mjs')));
          const client=createCbmClient({timeoutMs:3000});
          try {
            const result=await client.callTool('search_graph',{project,query,limit:10});
            return result.data?.results??[];
          } finally {await client.close();}
        };
        if(flags.rerank) adapters.rerank=async(query,rows)=>{
          const {rerankCandidates}=await import(pathToFileURL(path.join(directory,'rerank.mjs')));
          const result=await rerankCandidates(query,rows,{cacheDir:paths.cacheDir});
          return result.ok?result.reranked:[];
        };
      }
      const res = await extendedSearch(db, registry, {
        query,
        project: typeof flags.project === 'string' ? flags.project : '',
        kind: typeof flags.kind === 'string' ? flags.kind : '',
        tags: typeof flags.tags === 'string' ? flags.tags.split(',').map((s) => s.trim()).filter(Boolean) : [],
        limit,
        max_tokens: flags['max-tokens'] ? Number(flags['max-tokens']) : 600,
        files: typeof flags.files === 'string' ? flags.files.split(',') : [],
        legacy: Boolean(flags.legacy), vectorScorer,
      },adapters);
      record(db,res.results.length?'search':'empty');
      if (flags.artifact) {
        const {head,hash,diff}=reviewNote(paths,flags.artifact,{project:flags.project,diff:true},false);
        writeOut(JSON.stringify({schema:'answer/v1',uri:flags.artifact,head,hash,diff,project:flags.project,limit:Number(flags['max-tokens']||600),text:res.text}));
        return 0;
      }
      writeOut(flags.json ? JSON.stringify(res, null, 2) : res.text);
      return 0;
    } finally {
      db.close();
    }
  }

  if (cmd === 'read') {
    const uri = positionals[1];
    if (!uri) {
      writeErr('Error: `kb read <uri>` requires a note URI.');
      return 2;
    }
    ensureFreshIndex(paths.vaultDir, paths.cacheDir);
    const db = openIndex(paths.cacheDir);
    try {
      const registry = loadRegistry(paths.vaultDir);
      const res = readNote(db, registry, {
        uri,
        section: typeof flags.section === 'string' ? flags.section : '',
        format: typeof flags.format === 'string' ? flags.format : 'card',
        max_tokens: flags['max-tokens'] ? Number(flags['max-tokens']) : 1200,
      });
      record(db,res.found?'read':'empty',uri);
      writeOut(flags.json ? JSON.stringify(res, null, 2) : res.text);
      return res.found ? 0 : 1;
    } finally {
      db.close();
    }
  }

  if (cmd === 'capture') {
    let body = typeof flags.body === 'string' ? flags.body : '';
    if (!body && typeof flags['body-file'] === 'string') {
      body = fs.readFileSync(flags['body-file'], 'utf8');
    }
    const projectsStr =
      typeof flags.projects === 'string'
        ? flags.projects
        : typeof flags.project === 'string'
          ? flags.project
          : '';
    const res = captureNote(paths.vaultDir, paths.cacheDir, {
      claim_id: flags['claim-id'], scope: flags.scope, owner: flags.owner,
      kind: typeof flags.kind === 'string' ? flags.kind : '',
      slug: typeof flags.slug === 'string' ? flags.slug : '',
      title: typeof flags.title === 'string' ? flags.title : '',
      summary: typeof flags.summary === 'string' ? flags.summary : '',
      cue: typeof flags.cue === 'string' ? flags.cue : '',
      lesson: typeof flags.lesson === 'string' ? flags.lesson : '',
      evidence: typeof flags.evidence === 'string' ? flags.evidence : '',
      body,
      projects: projectsStr ? projectsStr.split(',').map((s) => s.trim()).filter(Boolean) : [],
      tags: typeof flags.tags === 'string' ? flags.tags.split(',').map((s) => s.trim()).filter(Boolean) : [],
      watched_paths: parseWatchedFlags(flags.watched),
      supersedes:
        typeof flags.supersedes === 'string'
          ? flags.supersedes.split(',').map((s) => s.trim()).filter(Boolean)
          : [],
      status: typeof flags.status === 'string' ? flags.status : 'active',
      update: Boolean(flags.update),
      force: Boolean(flags.force),
    });

    if (flags.json) {
      writeOut(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      const pinned = Object.entries(res.verified_commits || {})
        .map(([k, v]) => `${k}@${v}`)
        .join(', ');
      writeOut(`Captured ${res.uri} -> ${res.abs_path}${pinned ? ` (${pinned})` : ''}`);
    } else {
      writeErr('Capture rejected:');
      for (const e of res.errors || []) {
        writeErr(`  - [${e.code}] ${e.message}`);
      }
    }
    return res.ok ? 0 : 1;
  }

  if (cmd === 'add') {
    const rawTarget = positionals[1] || '.';
    const resolved = safeRealpath(path.resolve(rawTarget));
    const registry = loadRegistry(paths.vaultDir);
    const isCanonical = isCanonicalRepo(resolved, registry.discovery?.exclude_patterns || []);
    if (!isCanonical) {
      const msg = `Cannot register ${resolved}: not a canonical standalone git repo (must have a .git directory, not a worktree or excluded path)`;
      if (flags.json) writeOut(JSON.stringify({ ok: false, error: msg }, null, 2));
      else writeErr(`Error: ${msg}`);
      return 1;
    }
    const identity = getGitIdentity(resolved);
    const slug = String(flags.slug || path.basename(resolved))
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    const existing = registry.projects.find(
      (p) =>
        p.slug === slug ||
        safeRealpath(p.root_path) === resolved ||
        (identity.remote && p.remote && p.remote.toLowerCase() === identity.remote.toLowerCase())
    );
    if (existing) {
      const out = { ok: true, already_registered: true, project: existing };
      if (flags.json) writeOut(JSON.stringify(out, null, 2));
      else writeOut(`Already registered: ${existing.slug} -> ${existing.root_path} (cbm=${existing.cbm_project})`);
      return 0;
    }
    const entry = {
      slug,
      name: typeof flags.name === 'string' ? flags.name : path.basename(resolved),
      root_path: resolved,
      remote: identity.remote || '',
      cbm_project: computeCbmProjectName(resolved),
      summary: typeof flags.summary === 'string' ? flags.summary : `${path.basename(resolved)} canonical repository`,
      tags: typeof flags.tags === 'string' ? flags.tags.split(',').map((t) => t.trim()).filter(Boolean) : [slug],
    };
    registry.projects.push(entry);
    saveRegistry(paths.vaultDir, registry);

    let cardUri = null;
    const cardPath = path.join(paths.vaultDir, 'projects', `${slug}.md`);
    if (!flags['no-card'] && !fs.existsSync(cardPath)) {
      const cap = captureNote(paths.vaultDir, paths.cacheDir, {
        kind: 'project',
        slug,
        title: entry.name,
        projects: [slug],
        tags: entry.tags,
        summary: entry.summary,
        body: [
          '## Invariants',
          '- Record durable non-code invariants and deployment boundaries here (strict `/no-prose`).',
          '',
          '## Code Pointers',
          `- \`${slug}\` (\`${entry.cbm_project}\`): use \`codebase-memory-mcp\` for symbols and call graphs.`,
        ].join('\n'),
        watched_paths: { [slug]: ['README.md', 'AGENTS.md'] },
      });
      if (cap.ok) cardUri = cap.uri;
    }

    const syncRes = syncIndex(paths.vaultDir, paths.cacheDir, { writeCatalog: true });
    const out = { ok: true, already_registered: false, project: entry, card_uri: cardUri, synced_docs: syncRes.total_docs };
    if (flags.json) {
      writeOut(JSON.stringify(out, null, 2));
    } else {
      writeOut(`Registered: ${entry.slug} -> ${entry.root_path}`);
      writeOut(`  cbm_project: ${entry.cbm_project}`);
      if (cardUri) writeOut(`  L1 card:     ${cardUri}`);
      writeOut(`  catalog.md updated (${syncRes.total_docs} docs).`);
      writeOut(`Next: index code graph via codebase-memory-mcp index_repository(repo_path="${entry.root_path}")`);
    }
    return 0;
  }

  if (cmd === 'embed') {
    syncIndex(paths.vaultDir, paths.cacheDir);
    const res = await embedVault(paths.cacheDir, { force: Boolean(flags.force) });
    if (flags.json) {
      writeOut(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      writeOut(
        `Embedded vault (${res.duration_ms}ms): embedded=${res.embedded}, unchanged=${res.unchanged}, deleted=${res.deleted}, total=${res.total}, model=${res.model}`
      );
    } else {
      writeErr(`Embed failed: ${res.error}`);
    }
    return res.ok ? 0 : 1;
  }

  if (cmd === 'sync') {
    const res = syncIndex(paths.vaultDir, paths.cacheDir, {
      writeCatalog: Boolean(flags['write-catalog']),
      discover: Boolean(flags.discover),
      force: Boolean(flags.force),
    });
    let embRes = null;
    if (flags.embed) {
      embRes = await embedVault(paths.cacheDir, { force: Boolean(flags.force) });
      res.embed = embRes;
    }
    let gcRes = null;
    if (flags['gc-cbm']) {
      const registry = loadRegistry(paths.vaultDir);
      const apply = Boolean(flags.apply) && !flags['dry-run'];
      gcRes = gcCbmCache(registry, {
        cbmCacheDir: paths.cbmCacheDir,
        apply,
        includeNonCanonical: Boolean(flags['include-non-canonical']),
      });
      res.gc_cbm = gcRes;
    }
    if (flags.json) {
      writeOut(JSON.stringify(res, null, 2));
    } else {
      writeOut(
        `Synced vault (${res.duration_ms}ms): indexed=${res.indexed}, unchanged=${res.unchanged}, deleted=${res.deleted}, total=${res.total_docs}`
      );
      if (embRes) {
        if (embRes.ok) {
          writeOut(
            `Embedded (${embRes.duration_ms}ms): embedded=${embRes.embedded}, unchanged=${embRes.unchanged}, deleted=${embRes.deleted}, model=${embRes.model}`
          );
        } else {
          writeErr(`Embed skipped: ${embRes.error}`);
        }
      }
      for (const issue of res.claim_diagnostics) writeErr(issue.code + ' ' + issue.notes.join(', '));
      if (res.drifted_docs.length > 0) {
        writeOut(`Drifted (${res.drifted_docs.length}):`);
        for (const d of res.drifted_docs) {
          writeOut(`  - ${d.uri}: ${d.freshness}`);
        }
      }
      if (res.discovered.length > 0) {
        writeOut(`Discovered canonical repos (${res.discovered.length}):`);
        for (const r of res.discovered) {
          writeOut(`  - ${r.slug}: ${r.root_path} (cbm=${r.cbm_project})`);
        }
      }
      if (res.catalog_written) {
        writeOut(`Catalog written: ${res.catalog_written}`);
      }
      if (gcRes) {
        writeOut(
          `CBM GC [${gcRes.apply ? 'APPLY' : 'DRY-RUN'}]: kept=${gcRes.kept.length}, junk=${gcRes.junk.length}, deleted=${gcRes.deleted.length}, reclaimed=${formatBytes(gcRes.reclaimed_bytes)}`
        );
      }
    }
    return 0;
  }

  if (cmd === 'gc') {
    const registry = loadRegistry(paths.vaultDir);
    const apply = Boolean(flags.apply) && !flags['dry-run'];
    const res = gcCbmCache(registry, {
      cbmCacheDir: paths.cbmCacheDir,
      apply,
      includeNonCanonical: Boolean(flags['include-non-canonical']),
    });
    if (flags.json) {
      writeOut(JSON.stringify(res, null, 2));
    } else {
      const mode = res.apply ? 'APPLY' : 'DRY-RUN';
      writeOut(`CBM GC [${mode}] dir=${res.cbm_cache_dir}`);
      writeOut(`_config.db: ${res.config_exists ? `present (auto_index=${res.auto_index})` : 'missing'} (untouched)`);
      writeOut(`Kept canonical DBs: ${res.kept.length}`);
      for (const k of res.kept) {
        writeOut(`  KEEP  ${k.file} (${formatBytes(k.bytes)}) -> ${k.project}`);
      }
      const junkBytes = res.junk.reduce((s, j) => s + (j.bytes || 0), 0);
      writeOut(`Junk DBs: ${res.junk.length} (${formatBytes(junkBytes)})`);
      for (const j of res.junk) {
        writeOut(`  ${res.apply ? 'DEL  ' : 'JUNK '} ${j.file} [${j.reason}] (${formatBytes(j.bytes)})`);
      }
      if (res.non_canonical.length > 0) {
        writeOut(`Non-canonical DBs kept (not in registry) (${res.non_canonical.length}):`);
        for (const n of res.non_canonical) {
          writeOut(`  SKIP  ${n.file} [${n.reason}] (${formatBytes(n.bytes)}) -> ${n.root_path || 'unknown'}`);
        }
      }
      if (res.apply) {
        writeOut(`Deleted: ${res.deleted.length} DBs, reclaimed ${formatBytes(res.reclaimed_bytes)}`);
      }
      if (res.missing_canonical.length > 0) {
        writeOut(`Canonical projects missing CBM DB (${res.missing_canonical.length}):`);
        for (const m of res.missing_canonical) {
          writeOut(`  MISS  ${m.slug} (${m.cbm_project})`);
        }
      }
    }
    return 0;
  }

  if (cmd === 'lint' || cmd === 'check') {
    const targetArg = positionals[1];
    syncIndex(paths.vaultDir, paths.cacheDir);
    const db = openIndex(paths.cacheDir);
    try {
      let filesToLint = [];
      if (targetArg) {
        const resolved = path.isAbsolute(targetArg)
          ? targetArg
          : fs.existsSync(path.resolve(targetArg))
            ? path.resolve(targetArg)
            : path.join(paths.vaultDir, targetArg.replace(/^kb:\/\//, '').replace(/\.md$/, '') + '.md');
        if (!fs.existsSync(resolved)) {
          writeErr(`Error: File not found: ${targetArg}`);
          return 2;
        }
        filesToLint = [
          {
            absPath: resolved,
            relPath: path.relative(paths.vaultDir, resolved).replace(/\\/g, '/'),
          },
        ];
      } else {
        filesToLint = scanVaultFiles(paths.vaultDir);
      }

      const reports = [];
      let totalErrors = 0;

      for (const f of filesToLint) {
        const raw = fs.readFileSync(f.absPath, 'utf8');
        const doc = parseNote(raw, { relPath: f.relPath, absPath: f.absPath });
        const lint = lintNote(doc, { db });
        totalErrors += lint.errors.length;
        reports.push({
          id: doc.id,
          rel_path: f.relPath,
          ok: lint.ok,
          errors: lint.errors,
          warnings: lint.warnings,
        });
      }

      if (flags.json) {
        writeOut(JSON.stringify({ ok: totalErrors === 0, total_files: reports.length, total_errors: totalErrors, reports }, null, 2));
      } else {
        for (const r of reports) {
          if (r.ok && r.warnings.length === 0) {
            writeOut(`OK   ${r.rel_path}`);
          } else if (r.ok) {
            writeOut(`WARN ${r.rel_path}`);
            for (const w of r.warnings) writeOut(`       - [${w.code}] ${w.message}`);
          } else {
            writeOut(`FAIL ${r.rel_path}`);
            for (const e of r.errors) writeOut(`       - [${e.code}] ${e.message}`);
            for (const w of r.warnings) writeOut(`       - [${w.code}] ${w.message}`);
          }
        }
        writeOut(`Linted ${reports.length} note(s): ${totalErrors} error(s).`);
      }

      return totalErrors === 0 ? 0 : 1;
    } finally {
      db.close();
    }
  }

  if (cmd === 'probe') {
    if (typeof flags.init === 'string') {
      const registry = loadRegistry(paths.vaultDir);
      const spec = createDefaultProbeSpec(registry);
      const initPath = path.resolve(flags.init);
      fs.mkdirSync(path.dirname(initPath), { recursive: true });
      fs.writeFileSync(initPath, JSON.stringify(spec, null, 2) + '\n', 'utf8');
      if (flags.json) {
        writeOut(JSON.stringify({ ok: true, init: initPath, tasks: spec.tasks.length, variants: spec.variants.length }, null, 2));
      } else {
        writeOut(`Wrote probe spec: ${initPath} (${spec.tasks.length} task(s), ${spec.variants.length} variant(s))`);
      }
      return 0;
    }

    let spec;
    if (typeof flags.spec === 'string') {
      const specPath = path.resolve(flags.spec);
      if (!fs.existsSync(specPath)) {
        writeErr(`Error: Probe spec not found: ${flags.spec}`);
        return 2;
      }
      try {
        spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
      } catch (err) {
        writeErr(`Error: Invalid probe spec JSON: ${err.message}`);
        return 2;
      }
    } else {
      const registry = loadRegistry(paths.vaultDir);
      spec = createDefaultProbeSpec(registry);
    }

    ensureFreshIndex(paths.vaultDir, paths.cacheDir);
    const db = openIndex(paths.cacheDir);
    try {
      const registry = loadRegistry(paths.vaultDir);
      const res = runProbe(spec, {
        vaultDir: paths.vaultDir,
        cacheDir: paths.cacheDir,
        db,
        registry,
      });
      writeOut(flags.json ? JSON.stringify(res, null, 2) : formatProbeMarkdown(res));
      return 0;
    } finally {
      db.close();
    }
  }

  writeErr(`Unknown command: "${cmd}". Run \`kb --help\` for usage.`);
  return 2;
}
