import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { saveRegistry } from '../src/registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'kb.mjs');

function stripNodeSqliteExperimentalWarning(stderr) {
  const lines = String(stderr).split(/\r?\n/);
  const kept = [];
  let afterSqliteWarning = false;
  for (const line of lines) {
    if (/^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature\b/.test(line)) {
      afterSqliteWarning = true;
      continue;
    }
    if (
      afterSqliteWarning &&
      /^\(Use `node --trace-warnings .*` to show where the warning was created\)$/.test(line)
    ) {
      afterSqliteWarning = false;
      continue;
    }
    afterSqliteWarning = false;
    kept.push(line);
  }
  return kept.join('\n');
}

function setupTempEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-mcp-'));
  const vaultDir = path.join(tmp, 'vault');
  const cacheDir = path.join(tmp, 'cache');
  const cbmDir = path.join(tmp, 'cbm');
  const repoDir = path.join(tmp, 'repos', 'orders-api');

  fs.mkdirSync(path.join(vaultDir, 'projects'), { recursive: true });
  fs.mkdirSync(cbmDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { env: gitEnv });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# orders-api\n');
  execFileSync('git', ['-C', repoDir, 'add', '.'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { env: gitEnv });
  const headShort = execFileSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();

  saveRegistry(vaultDir, {
    version: 1,
    vault_name: 'mcp-test-vault',
    discovery: { roots: [], exclude_patterns: [] },
    projects: [
      {
        slug: 'orders-api',
        name: 'Orders API',
        root_path: repoDir,
        cbm_project: 'orders-api',
        summary: 'Order intake and fulfilment API',
        tags: ['nodejs'],
      },
    ],
  });

  fs.writeFileSync(
    path.join(vaultDir, 'projects', 'orders-api.md'),
    `---
id: projects/orders-api
kind: project
title: Orders API
projects: [orders-api]
tags: [deploy, selfhost]
status: active
summary: Order intake and fulfilment API running via Docker Compose.
verified_commits:
  orders-api: "${headShort}"
---

## Invariants
- Never commit .env secrets.

## Code Pointers
- \`deploy/docker-compose.yml\`
`,
    'utf8'
  );

  return { tmp, vaultDir, cacheDir, cbmDir, repoDir, headShort };
}

test('MCP stdio server NDJSON JSON-RPC 2.0 round-trip across initialize, tools/list, and all 5 tools', async (t) => {
  const { tmp, vaultDir, cacheDir, cbmDir } = setupTempEnv();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const child = spawn(process.execPath, [BIN_PATH, 'mcp'], {
    env: {
      ...process.env,
      KB_VAULT_DIR: vaultDir,
      KB_CACHE_DIR: cacheDir,
      CBM_CACHE_DIR: cbmDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stderrChunks = [];
  child.stderr.on('data', (d) => stderrChunks.push(d.toString()));

  const pending = new Map();
  let stdoutBuf = '';
  const allStdoutLines = [];

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      allStdoutLines.push(line);
      const parsed = JSON.parse(line); // Fails immediately if non-JSON-RPC noise ever hits stdout
      const waiter = pending.get(parsed.id);
      if (waiter) {
        pending.delete(parsed.id);
        waiter(parsed);
      }
    }
  });

  function send(msg) {
    return new Promise((resolve, reject) => {
      if (msg.id !== undefined) {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for id=${msg.id}`)), 5000);
        pending.set(msg.id, (res) => {
          clearTimeout(timer);
          resolve(res);
        });
      }
      child.stdin.write(JSON.stringify(msg) + '\n');
      if (msg.id === undefined) resolve(null);
    });
  }

  // 1. initialize
  const initRes = await send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  assert.equal(initRes.result.protocolVersion, '2025-03-26');
  assert.equal(initRes.result.serverInfo.name, 'local-kb');
  assert.deepEqual(initRes.result.capabilities, { tools: {} });

  // 2. notifications/initialized (no response expected)
  await send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // 3. ping
  const pingRes = await send({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(pingRes.result, {});

  // 4. tools/list -> exact 5 tools
  const listRes = await send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const toolNames = listRes.result.tools.map((tool) => tool.name);
  assert.deepEqual(toolNames, ['kb_route', 'kb_search', 'kb_read', 'kb_capture', 'kb_sync']);

  // 5. tools/call -> kb_sync
  const syncRes = await send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'kb_sync', arguments: { write_catalog: true } },
  });
  assert.equal(syncRes.result.isError, false);
  assert.match(syncRes.result.content[0].text, /Synced vault/);
  assert.ok(fs.existsSync(path.join(vaultDir, 'catalog.md')));

  // 6. tools/call -> kb_route
  const routeRes = await send({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'kb_route', arguments: { query: 'selfhost' } },
  });
  assert.equal(routeRes.result.isError, false);
  assert.match(routeRes.result.content[0].text, /L0 Catalog/);
  assert.match(routeRes.result.content[0].text, /cbm=orders-api/);

  // 7. tools/call -> kb_search
  const searchRes = await send({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'kb_search', arguments: { query: 'Docker Compose', project: 'orders-api' } },
  });
  assert.equal(searchRes.result.isError, false);
  assert.match(searchRes.result.content[0].text, /kb:\/\/projects\/orders-api/);

  // 8. tools/call -> kb_read (capsule)
  const readRes = await send({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'kb_read', arguments: { uri: 'kb://projects/orders-api', format: 'capsule' } },
  });
  assert.equal(readRes.result.isError, false);
  assert.match(readRes.result.content[0].text, /Never commit \.env secrets/);

  // 9. tools/call -> kb_capture (clean note)
  const capRes = await send({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: {
      name: 'kb_capture',
      arguments: {
        kind: 'gotcha',
        slug: 'compose-network',
        title: 'Docker Compose Internal Network',
        summary: 'Attach worker and web to the same external bridge network.',
        cue: 'Docker Compose worker cannot reach api service by name',
        lesson: 'Attach worker and api to the same external bridge network.',
        evidence: 'docker compose logs worker: dial tcp: lookup api on 127.0.0.11: no such host',
        projects: ['orders-api'],
        tags: ['docker', 'network'],
        body: '## Invariants\n- Both services must declare `app_net`.\n',
      },
    },
  });
  assert.equal(capRes.result.isError, false);
  assert.match(capRes.result.content[0].text, /Captured kb:\/\/gotchas\/compose-network/);

  // 10. tools/call -> kb_capture (rejected by /no-prose)
  const capReject = await send({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: {
      name: 'kb_capture',
      arguments: {
        kind: 'gotcha',
        title: 'Bad Dump',
        summary: '',
        body: 'No summary provided',
      },
    },
  });
  assert.equal(capReject.result.isError, true);
  assert.match(capReject.result.content[0].text, /missing_summary/);

  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  assert.equal(stripNodeSqliteExperimentalWarning(stderrChunks.join('')), '');
  assert.equal(allStdoutLines.length, 9);
});

test('kb add registers a canonical repo and creates its project card', (t) => {
  const { tmp, vaultDir, cacheDir, cbmDir } = setupTempEnv();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = path.join(tmp, 'repos', 'new-service');
  fs.mkdirSync(repoDir, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['-C', repoDir, 'init', '-b', 'main'], { env: gitEnv });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# new-service\n');
  execFileSync('git', ['-C', repoDir, 'add', '.'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { env: gitEnv });

  const env = {
    ...process.env,
    KB_VAULT_DIR: vaultDir,
    KB_CACHE_DIR: cacheDir,
    CBM_CACHE_DIR: cbmDir,
  };

  const addOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'add', repoDir, '--json'], { encoding: 'utf8', env })
  );
  assert.equal(addOut.ok, true);
  assert.equal(addOut.already_registered, false);
  assert.equal(addOut.project.slug, 'new-service');
  assert.equal(addOut.card_uri, 'kb://projects/new-service');
  assert.ok(addOut.synced_docs >= 2);

  const cardPath = path.join(vaultDir, 'projects', 'new-service.md');
  assert.ok(fs.existsSync(cardPath), 'kb add must write the project card');
  const cardContent = fs.readFileSync(cardPath, 'utf8');
  assert.match(cardContent, /kind: project/);
  assert.match(cardContent, /summary: new-service canonical repository/);
});

test('CLI commands work end-to-end with --json output and exit codes', (t) => {
  const { tmp, vaultDir, cacheDir, cbmDir } = setupTempEnv();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const env = {
    ...process.env,
    KB_VAULT_DIR: vaultDir,
    KB_CACHE_DIR: cacheDir,
    CBM_CACHE_DIR: cbmDir,
  };

  const syncOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'sync', '--write-catalog', '--json'], { encoding: 'utf8', env })
  );
  assert.equal(syncOut.total_docs, 1);

  const routeOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'route', 'fulfilment', '--json'], { encoding: 'utf8', env })
  );
  assert.equal(routeOut.catalog.length, 1);

  const searchOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'search', 'Docker', '--json'], { encoding: 'utf8', env })
  );
  assert.equal(searchOut.results[0].uri, 'kb://projects/orders-api');

  const readOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'read', 'kb://projects/orders-api', '--format', 'capsule', '--json'], {
      encoding: 'utf8',
      env,
    })
  );
  assert.equal(readOut.found, true);

  const lintOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'lint', '--json'], { encoding: 'utf8', env })
  );
  assert.equal(lintOut.ok, true);

  const gcOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'gc', '--cbm', '--json'], { encoding: 'utf8', env })
  );
  assert.equal(gcOut.apply, false);
  assert.equal(gcOut.missing_canonical.length, 1);
});

test('MCP kb_search auto-hybrid path handles indexed vectors without crashing', async (t) => {
  const { tmp, vaultDir, cacheDir, cbmDir } = setupTempEnv();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  fs.mkdirSync(path.join(vaultDir, 'gotchas'), { recursive: true });
  fs.writeFileSync(
    path.join(vaultDir, 'gotchas', 'docker-compose-trap.md'),
    `---
id: gotchas/docker-compose-trap
kind: gotcha
title: Docker Compose Trap
projects: [orders-api]
tags: [docker, compose]
status: active
summary: Keep Docker Compose networks pinned across upgrades.
---

## Invariants
- Never drop the shared Docker Compose volume.
`,
    'utf8'
  );

  const env = {
    ...process.env,
    KB_VAULT_DIR: vaultDir,
    KB_CACHE_DIR: cacheDir,
    CBM_CACHE_DIR: cbmDir,
  };

  execFileSync(process.execPath, [BIN_PATH, 'sync', '--json'], { encoding: 'utf8', env });

  // Simulate indexed sqlite-vec metadata so hasIndexedVectors(db) returns true
  const db = new DatabaseSync(path.join(cacheDir, 'index.sqlite'));
  db.exec(`
    CREATE TABLE IF NOT EXISTS vec_meta (
      doc_id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO vec_meta(doc_id, model, dims, sha256, updated_at)
    VALUES ('projects/orders-api', 'test-model', 384, 'abc', '2026-12-15T00:00:00Z');
  `);
  db.close();

  const child = spawn(process.execPath, [BIN_PATH, 'mcp'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      child.kill();
    } catch {
      // ignore
    }
  });

  const pending = new Map();
  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  const send = (payload) =>
    new Promise((resolve) => {
      if (payload.id !== undefined) pending.set(payload.id, resolve);
      child.stdin.write(JSON.stringify(payload) + '\n');
      if (payload.id === undefined) resolve(null);
    });

  await send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  });

  // Auto-hybrid omitted with >= 2 lexical hits exercises the fast short-circuit branch
  const searchRes = await send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'kb_search', arguments: { query: 'Docker Compose', project: 'orders-api' } },
  });

  assert.equal(searchRes.result.isError, false);
  assert.match(searchRes.result.content[0].text, /kb:\/\/projects\/orders-api/);
  assert.match(searchRes.result.content[0].text, /kb:\/\/gotchas\/docker-compose-trap/);

  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
});
