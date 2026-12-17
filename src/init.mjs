import fs from 'node:fs';
import path from 'node:path';
import { stringifyYaml } from './yaml.mjs';

export const STARTER_DIRS = ['projects', 'contracts', 'adr', 'gotchas'];

export function starterRegistry(vaultName = 'kb-vault') {
  return {
    version: 1,
    vault_name: vaultName,
    discovery: {
      roots: [],
      exclude_patterns: ['**/.worktrees/**', '**/scratch/**', '**/node_modules/**'],
    },
    projects: [
      {
        slug: 'example-project',
        name: 'Example Project',
        root_path: '~/projects/example-project',
        remote: '',
        cbm_project: 'example-project',
        summary: 'Starter project card; replace it with a real repository.',
        tags: ['example'],
      },
    ],
  };
}

export function starterFiles(vaultName = 'kb-vault') {
  return {
    'registry.yaml': stringifyYaml(starterRegistry(vaultName)),
    'projects/example-project.md': `---
id: projects/example-project
kind: project
title: Example Project
projects: [example-project]
tags: [example]
status: active
summary: Starter project card; replace it with your own repo invariants and boundaries.
---

## Invariants
- Register real repos with \`kb add <repo-path>\`; keep durable non-code invariants here.
- Bullets, exact paths, and commands only; no narrative prose.

## Code Pointers
- \`README.md\` — project overview.
- \`deploy/\` — deployment manifests when present.
`,
    'contracts/example-contract.md': `---
id: contracts/example-contract
kind: contract
title: Example Service Contract
projects: [example-project]
tags: [example, contract]
status: active
summary: Starter cross-service contract note; document shared env vars, ports, and wire formats.
---

## Boundary
- Producer: \`example-project\`; add the consumer repo before relying on this note.

## Wire Format
- Events carry \`id\`, \`type\`, \`created_at\`, and a stable idempotency key.
- Retries reuse the same idempotency key for at least 24 hours.

## Env
- \`EXAMPLE_QUEUE_URL\` — shared queue endpoint; never commit real credentials.
`,
    'adr/0001-example-decision.md': `---
id: adr/0001-example-decision
kind: adr
title: "ADR 0001: Record Decisions Next to the Code They Govern"
projects: [example-project]
tags: [example, adr]
status: active
summary: Starter ADR; keep decision, rejected options, and constraints short and concrete.
---

## Decision
- Store durable cross-repo decisions in \`adr/\` and link affected project slugs.

## Rejected Options
- Long prose in \`AGENTS.md\` — drifts from code and is expensive to load.

## Constraints
- One decision per note; supersede instead of rewriting history.
`,
    'gotchas/example-gotcha.md': `---
id: gotchas/example-gotcha
kind: gotcha
title: "Example Gotcha: Pin Image Tags Before Redeploying"
projects: [example-project]
tags: [example, deploy]
status: active
summary: "Pin the deploy image tag in env config; :latest silently changes what a rollback restores."
cue: Deploy rollback seems to revert a service, then the next compose up pulls a newer image.
evidence: "deploy log: rollback to api:2026-03-rollback, then compose up recreated api from :latest"
watched_paths:
  example-project:
    - deploy/docker-compose.yml
    - .env.example
---

## Invariants
- Set the image tag in \`.env\` before every deploy; never rely on \`:latest\`.
- Record the release tag in the deploy log so rollback targets are explicit.
`,
  };
}

export function initVault(vaultDir, { force = false } = {}) {
  const resolved = path.resolve(vaultDir);
  fs.mkdirSync(resolved, { recursive: true });

  const created = [];
  const skipped = [];

  for (const dir of STARTER_DIRS) {
    const dirPath = path.join(resolved, dir);
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
      created.push(`${dir}/`);
    }
  }

  const files = starterFiles(path.basename(resolved));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(resolved, relPath);
    if (fs.existsSync(absPath) && !force) {
      skipped.push(relPath);
      continue;
    }
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, absPath);
    created.push(relPath);
  }

  return {
    ok: true,
    vault_dir: resolved,
    created,
    skipped,
  };
}
