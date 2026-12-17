import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry } from '../src/registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'kb.mjs');

test('kb init scaffolds starter directories, registry, and lint-clean sample notes non-destructively', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-init-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const vaultDir = path.join(tmp, 'vault');
  const cacheDir = path.join(tmp, 'cache');
  const env = { ...process.env, KB_VAULT_DIR: vaultDir, KB_CACHE_DIR: cacheDir };

  const initOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'init', vaultDir, '--json'], { encoding: 'utf8', env })
  );
  assert.equal(initOut.ok, true);
  assert.equal(initOut.vault_dir, vaultDir);
  assert.ok(initOut.created.includes('registry.yaml'));
  for (const dir of ['projects', 'contracts', 'adr', 'gotchas']) {
    assert.ok(fs.statSync(path.join(vaultDir, dir)).isDirectory());
  }

  const registry = loadRegistry(vaultDir);
  assert.equal(registry.projects.length, 1);
  assert.equal(registry.projects[0].slug, 'example-project');

  // Starter notes pass /no-prose lint and the check alias
  const lintOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'check', '--json'], { encoding: 'utf8', env })
  );
  assert.equal(lintOut.ok, true);
  assert.equal(lintOut.total_files, 4);

  // Route works immediately after init
  const routeOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'route', '--json'], { encoding: 'utf8', env })
  );
  assert.equal(routeOut.catalog.length, 1);
  assert.equal(routeOut.catalog[0].slug, 'example-project');

  // Re-running init keeps existing files untouched
  const customPath = path.join(vaultDir, 'projects', 'example-project.md');
  fs.writeFileSync(customPath, 'custom content\n', 'utf8');
  const secondOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'init', vaultDir, '--json'], { encoding: 'utf8', env })
  );
  assert.equal(secondOut.created.length, 0);
  assert.ok(secondOut.skipped.includes('registry.yaml'));
  assert.equal(fs.readFileSync(customPath, 'utf8'), 'custom content\n');

  // --force restores starter files
  const forcedOut = JSON.parse(
    execFileSync(process.execPath, [BIN_PATH, 'init', vaultDir, '--force', '--json'], { encoding: 'utf8', env })
  );
  assert.ok(forcedOut.created.includes('projects/example-project.md'));
  assert.match(fs.readFileSync(customPath, 'utf8'), /kind: project/);
});

test('kb init next steps print kb sync and shell-quote the vault path', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'local-kb-init-text-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const vaultDir = path.join(tmp, "vault 'quoted' dir");
  const cacheDir = path.join(tmp, 'cache');
  const env = { ...process.env, KB_VAULT_DIR: vaultDir, KB_CACHE_DIR: cacheDir };

  const out = execFileSync(process.execPath, [BIN_PATH, 'init', vaultDir], { encoding: 'utf8', env });
  const quoted = `'${vaultDir.replace(/'/g, `'\\''`)}'`;
  assert.ok(out.includes(`KB_VAULT_DIR=${quoted} kb sync`), out);
  assert.doesNotMatch(out, /node bin\/kb\.mjs/);
});
