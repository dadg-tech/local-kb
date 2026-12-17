import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFrontmatter, parseYaml, serializeFrontmatter, stringifyYaml } from '../src/yaml.mjs';

test('parseYaml handles registry.yaml with nested maps, lists of maps, inline arrays, URLs, and comments', () => {
  const sample = `
# Registry configuration
version: 1
vault_name: kb-vault # inline comment
discovery:
  roots:
    - ~/code
    - ~/src
  exclude_patterns:
    - "**/.worktrees/**"
    - "**/scratch/**"
projects:
  - slug: orders-api
    name: Orders API
    root_path: /Users/dev/code/orders-api
    remote: git@github.com:acme/orders-api.git
    cbm_project: Users-dev-code-orders-api
    summary: "Order intake API: web + queue"
    tags: [nodejs, postgres, redis]
  - slug: billing-worker
    name: Billing Worker
    root_path: /Users/dev/code/billing-worker
    remote: https://github.com/acme/billing-worker.git
    cbm_project: Users-dev-code-billing-worker
    summary: Scheduled billing worker
    tags:
      - node
      - cron
`;

  const parsed = parseYaml(sample);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.vault_name, 'kb-vault');
  assert.deepEqual(parsed.discovery.roots, ['~/code', '~/src']);
  assert.deepEqual(parsed.discovery.exclude_patterns, ['**/.worktrees/**', '**/scratch/**']);
  assert.equal(parsed.projects.length, 2);
  assert.equal(parsed.projects[0].slug, 'orders-api');
  assert.equal(parsed.projects[0].remote, 'git@github.com:acme/orders-api.git');
  assert.equal(parsed.projects[0].summary, 'Order intake API: web + queue');
  assert.deepEqual(parsed.projects[0].tags, ['nodejs', 'postgres', 'redis']);
  assert.equal(parsed.projects[1].remote, 'https://github.com/acme/billing-worker.git');
  assert.deepEqual(parsed.projects[1].tags, ['node', 'cron']);
});

test('parseYaml handles scalars, booleans, numbers, null, inline objects, and block scalars', () => {
  const sample = `
enabled: true
disabled: false
empty_val: null
tilde_null: ~
count: 42
ratio: 3.14
quoted_num: "12345"
inline_obj: { api: "24f89431", worker: "abcd1234" }
empty_arr: []
empty_map: {}
notes: |
  line one
  line two
`;
  const parsed = parseYaml(sample);
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.disabled, false);
  assert.equal(parsed.empty_val, null);
  assert.equal(parsed.tilde_null, null);
  assert.equal(parsed.count, 42);
  assert.equal(parsed.ratio, 3.14);
  assert.equal(parsed.quoted_num, '12345');
  assert.deepEqual(parsed.inline_obj, { api: '24f89431', worker: 'abcd1234' });
  assert.deepEqual(parsed.empty_arr, []);
  assert.deepEqual(parsed.empty_map, {});
  assert.equal(parsed.notes, 'line one\nline two\n');
});

test('frontmatter round-trip serialization preserves nested maps, timestamps, and special chars', () => {
  const original = {
    id: 'contracts/order-events',
    kind: 'contract',
    title: 'Order Events: Auth & Retries',
    projects: ['orders-api', 'billing-worker'],
    tags: ['events', 'webhook'],
    status: 'active',
    summary: 'Shared signature header and idempotency rules #critical',
    verified_commits: {
      'orders-api': '24f89431',
      'billing-worker': '00991122',
    },
    verified_at: '2026-12-15T13:57:29Z',
    watched_paths: {
      'orders-api': ['deploy/**', 'src/api/events.ts'],
    },
  };
  const body = '## Invariants\n- Always verify the X-Signature-Hmac header.\n';
  const md = serializeFrontmatter(original, body);
  const reparsed = parseFrontmatter(md);

  assert.equal(reparsed.hasFrontmatter, true);
  assert.deepEqual(reparsed.data, original);
  assert.equal(reparsed.body.trim(), body.trim());
});

test('stringifyYaml round-trips complex nested list of maps cleanly', () => {
  const data = {
    version: 1,
    projects: [
      { slug: 'a', tags: ['x', 'y'], active: true },
      { slug: 'b', tags: [], active: false },
    ],
  };
  const yaml = stringifyYaml(data);
  assert.deepEqual(parseYaml(yaml), data);
});
