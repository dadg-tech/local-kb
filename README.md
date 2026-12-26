# local-kb

[![CI](https://github.com/dadg-tech/local-kb/actions/workflows/ci.yml/badge.svg)](https://github.com/dadg-tech/local-kb/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Discussions](https://img.shields.io/badge/GitHub-Discussions-9cff48?style=flat-square&logo=github&logoColor=black)](https://github.com/dadg-tech/local-kb/discussions)
[![Support via Tribute](https://img.shields.io/badge/Support-Tribute-22b8ff?style=flat-square&logo=telegram&logoColor=white)](https://web.tribute.tg/d/WNc)

> **Free, local-first & open-source — plug it into your repos and use it!** Zero cloud lock-in, zero telemetry. Questions, workflows & ideas are welcome in [Discussions](https://github.com/dadg-tech/local-kb/discussions).

**Local-first multi-repo knowledge base for coding agents: Markdown vault, SQLite FTS5 search, CLI, and MCP stdio server.**

## The problem

Coding agents are good at reading the code in front of them and bad at remembering the things that live *between* repositories: shared event schemas, env var contracts, accepted architecture decisions, deploy traps, and the reason a rollback broke last month.

Pasting all of that into `AGENTS.md` or a system prompt is expensive and goes stale. `local-kb` keeps it in a plain Markdown vault on your machine and serves it through **progressive disclosure**:

- **L0 — Route**: cheap project catalog with freshness and top pointers.
- **L1 — Search / Read**: compact pointers, then one card, capsule, or section on demand.
- **L2 — Live code**: fetch symbols and call graphs from the code itself when needed.

Every read is token-budgeted, every note is linted against prose and code dumps, and every linked note tracks git `HEAD` so drift is visible.

## Architecture

```mermaid
flowchart LR
  subgraph Vault["Vault (plain Markdown + YAML frontmatter)"]
    P[projects/] --- C[contracts/] --- A[adr/] --- G[gotchas/] --- R[registry.yaml]
  end

  Vault --> IDX[(SQLite index<br/>FTS5 + optional sqlite-vec)]
  IDX --> L0["L0 · kb_route<br/>catalog · freshness · top pointers"]
  L0 --> L1["L1 · kb_search / kb_read<br/>pointers · card · capsule · section"]
  L1 --> L2["L2 · live code<br/>source · AST · code graph"]
```

```text
Vault ──► SQLite FTS5 ──► L0 route ──► L1 search/read ──► L2 live code
                              │
                              └─ project lessons (gotcha cues) + git HEAD drift
```

## Features

- **Plain-text vault** — four note kinds (`project`, `contract`, `adr`, `gotcha`) with YAML frontmatter.
- **Fast local search** — SQLite FTS5 with BM25 ranking, EN/RU prefix stemming and bilingual aliases; no server process.
- **MCP stdio server** — `kb_route`, `kb_search`, `kb_read`, `kb_capture`, `kb_sync` for Claude, Codex, Cursor, or any MCP client.
- **Token budgets** — every tool caps output and returns a truncation hint instead of flooding context.
- **`/no-prose` linting** — rejects missing summaries, code dumps, interface restatements, package script listings, and near-duplicates.
- **Git drift tracking** — notes pin the `HEAD` of linked repos; `freshness` reports `fresh`, `drifted`, or `missing_repo`.
- **Transactional capture** — atomic writes, duplicate detection, and gotcha experience triad validation (`cue` + `lesson` + `evidence`).
- **Optional hybrid recall** — sqlite-vec + multilingual ONNX embeddings fused with BM25 via reciprocal rank fusion.
- **Offline retrieval probe** — compare search/route presets on recall, MRR, cue hit rate, and token cost.

## Requirements

- Node.js **>= 22.15** (uses the built-in `node:sqlite` module with FTS5 support)
- `git` on `PATH` for drift tracking and `kb add`
- No database server, no daemon, no telemetry

## Quickstart

Try the bundled example vault first — no setup needed:

```bash
git clone https://github.com/dadg-tech/local-kb.git
cd local-kb
npm ci

KB_VAULT_DIR=./examples/vault node bin/kb.mjs route "order events"
KB_VAULT_DIR=./examples/vault node bin/kb.mjs search "rollback" --kind gotcha
KB_VAULT_DIR=./examples/vault node bin/kb.mjs read kb://contracts/order-events --format capsule
KB_VAULT_DIR=./examples/vault node bin/kb.mjs lint
```

To use the `kb` command everywhere:

```bash
npm link
export KB_VAULT_DIR=./examples/vault
kb route "order events"
```

### Create your own vault

```bash
kb init ~/kb-vault
export KB_VAULT_DIR=~/kb-vault

# Register real repositories (canonical git checkouts)
kb add ~/projects/orders-api --slug orders-api
kb add ~/projects/billing-worker --slug billing-worker

# Capture shared truth
kb capture --kind contract --slug order-events --title "Order Events Contract" \
  --summary "Shared order event payload and signature rules." \
  --projects orders-api,billing-worker \
  --body-file docs/order-events.md

kb capture --kind gotcha --slug compose-rollback-tag --title "Compose rollback pulls :latest" \
  --cue "Rollback appears to work, then compose up recreates the service from :latest" \
  --lesson "Pin API_IMAGE_TAG in .env before every deploy" \
  --evidence "deploy log: recreated api from :latest; outage 14m" \
  --projects orders-api \
  --body "## Invariants
- Set API_IMAGE_TAG to an immutable tag before docker compose up."

kb sync --write-catalog
kb lint
```

## Vault layout

```text
<vault>/
├── registry.yaml          # projects, discovery roots, exclude patterns
├── catalog.md             # optional generated index (kb sync --write-catalog)
├── projects/<slug>.md     # ownership, invariants, code pointers
├── contracts/<slug>.md    # cross-repo env, ports, queues, wire formats
├── adr/<slug>.md          # decision + rejected options + constraints
└── gotchas/<slug>.md      # cue + lesson/summary + evidence + watched_paths
```

Example note:

```markdown
---
id: gotchas/compose-rollback-image-tag
kind: gotcha
title: "Gotcha: Compose Rollback Pulls :latest Again"
projects: [orders-api]
tags: [docker, compose, deploy]
status: active
summary: Pin the API image tag in .env before every deploy.
cue: A rollback appears to restore the previous image, then compose up recreates it from :latest.
evidence: "deploy log: rollback to api:2026-03-rollback, then compose up recreated api from :latest"
watched_paths:
  orders-api:
    - deploy/docker-compose.yml
---

## Invariants
- Set `API_IMAGE_TAG` to an immutable tag before running `docker compose up -d`.
```

## CLI

| Command | What it does |
| --- | --- |
| `kb init [dir]` | Scaffold `projects/`, `contracts/`, `adr/`, `gotchas/`, `registry.yaml`, and starter notes. Non-destructive; `--force` restores starter files. |
| `kb route [query] [--project <slug>]` | L0 catalog, freshness, top pointers, and active project lessons. |
| `kb search [query] [--project <slug>] [--kind <kind>] [--tags a,b] [--hybrid]` | Ranked pointers with gist, cue, freshness, and score. |
| `kb read <uri> [--section <anchor>] [--format card\|capsule\|section]` | Read one note, section, or compact capsule. |
| `kb capture --kind <kind> --title <title> --body <md> [--cue ...] [--lesson ...] [--evidence ...]` | Validate, write atomically, pin git `HEAD`, and index. Use `--update` to revise or `--supersedes` to replace. |
| `kb add <repo-path> [--slug <slug>]` | Register a canonical git repo and create its project card. |
| `kb sync [--write-catalog] [--discover] [--embed] [--gc-cbm] [--apply]` | Incremental index sync, optional catalog, repo discovery, embeddings, or cache GC. |
| `kb lint [file]` / `kb check [file]` | Run `/no-prose` checks over the vault or one note. |
| `kb embed [--force]` | Build or refresh sqlite-vec embeddings (downloads `Xenova/multilingual-e5-small` on first use). |
| `kb gc [--cbm] [--apply]` | Dry-run or delete stale code-graph cache DBs while keeping canonical ones and `_config.db`. |
| `kb probe [--spec <file>] [--init <file>]` | Offline retrieval harness with Markdown or `--json` reports. |
| `kb mcp` | Start the MCP stdio server. |

All read commands accept `--json`; every command accepts `--vault <dir>` and `--cache <dir>`.

### Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `KB_VAULT_DIR` | `~/kb-vault` | Markdown vault root. |
| `KB_CACHE_DIR` | `~/.cache/local-kb` | SQLite index and optional embedding cache. |
| `CBM_CACHE_DIR` | `~/.cache/codebase-memory-mcp` | Optional code-graph cache inspected by `kb gc --cbm`. |
| `KB_HYBRID` | unset | Set to `1` to force hybrid search when embeddings exist. |

## MCP setup

The server speaks NDJSON JSON-RPC 2.0 over stdio. Use absolute paths for the vault and `bin/kb.mjs`.

Server command:

```bash
node /abs/path/to/local-kb/bin/kb.mjs mcp
```

Exposed tools: `kb_route`, `kb_search`, `kb_read`, `kb_capture`, `kb_sync`.

### Claude Code / Claude Desktop

Create `.mcp.json` in your project root (Claude Code) or add the same `mcpServers` entry to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "local-kb": {
      "type": "stdio",
      "command": "node",
      "args": ["/abs/path/to/local-kb/bin/kb.mjs", "mcp"],
      "env": {
        "KB_VAULT_DIR": "/abs/path/to/vault"
      }
    }
  }
}
```

Claude Code can also register it directly:

```bash
claude mcp add-json local-kb --scope user '{"type":"stdio","command":"node","args":["/abs/path/to/local-kb/bin/kb.mjs","mcp"],"env":{"KB_VAULT_DIR":"/abs/path/to/vault"}}'
```

### Codex CLI

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.local-kb]
command = "node"
args = ["/abs/path/to/local-kb/bin/kb.mjs", "mcp"]
env = { KB_VAULT_DIR = "/abs/path/to/vault" }
```

### Cursor

Add to `.cursor/mcp.json` in the project or `~/.cursor/mcp.json` globally:

```json
{
  "mcpServers": {
    "local-kb": {
      "command": "node",
      "args": ["/abs/path/to/local-kb/bin/kb.mjs", "mcp"],
      "env": {
        "KB_VAULT_DIR": "/abs/path/to/vault"
      }
    }
  }
}
```

### Agent skill

[`skills/kb/SKILL.md`](skills/kb/SKILL.md) documents the L0 -> L1 -> L2 workflow, capture discipline, and `/no-prose` rules. Copy it into your agent's skills directory if your client supports skills.

## Testing

```bash
npm test
```

The suite runs on Node's built-in test runner with no network or model downloads. It covers YAML/frontmatter parsing, FTS5 search and Cyrillic transliteration, incremental indexing, drift detection, `/no-prose` capture linting, MCP stdio round-trips, CLI commands, cache GC, init scaffolding, and the retrieval probe.

## License

MIT © 2026 Gleb / TaWerKa111

---

## More from DADG Labs

- [LocalLLMBar](https://github.com/dadg-tech/LocalLLMBar) — Monitor and unload local LLMs on Apple Silicon
- [MicPin (SteadyMic)](https://github.com/TaWerKa111/MicPin) — Keep your preferred mic selected when AirPods connect
- [handy-ru-mlx](https://github.com/dadg-tech/handy-ru-mlx) — Local Russian dictation on Apple Silicon
- [sync-harnesses](https://github.com/dadg-tech/sync-harnesses) — Sync coding-agent rules and MCP configs
- [Check-in MCP](https://github.com/dadg-tech/checkin-mcp) — Read-only MCP access to your Check-in garage
- [Корзина](https://github.com/dadg-tech/vkusvill-codex-marketplace) — Grocery lists and shopping comparisons in Codex

[All DADG Labs projects](https://dadg-tech.github.io)

## Support

**local-kb** (and the whole `kb-*` suite) is free and open-source — please use it in your own projects and share feedback.

If it saves you tokens and context headaches, you can support development via **[Tribute](https://web.tribute.tg/d/WNc)** ([open in Telegram](https://t.me/tribute/app?startapp=dWNc)) ☕

## Path rules v1

Set `KB_PATH_RULES=v1` to validate watched patterns. Omit the variable to keep legacy behavior.
The release includes `src/path-v1.mjs` and `src/path-v1.json` with the source checksum and compatibility cases.
Copy both files together. Run `npm test` to verify the snapshot.
Patterns support basename matches, directory suffixes, wildcards, classes, and up to 64 brace alternatives.
Unsupported syntax produces a diagnostic. Repository discovery and literal body references keep their own rules.
Preview changes without opening the vault with `kb compare-paths "src/*.{ts,js}" src/a.ts`.

## Review a claim before updating its Git pin

Each note may carry one stable `claim_id`, a `scope`, an `owner` and `evidence`.
Use the finding ID as the claim ID to link Studio reports. Capture accepts
`--claim-id`, `--scope`, `--owner`, `--evidence` and `--supersedes`.
Use note IDs for replacements. Run `kb sync --json` to see `claim_diagnostics`.
A cycle or multiple active notes for one claim and scope requires review.

Run `kb reconcile kb://adr/script --project orders --diff` to inspect up to 4096 characters of the Git diff.
The JSON includes the full project head and a hash of the Markdown file.
After reviewing the evidence, run the following command with those values.

```sh
kb verify kb://adr/script --project orders --expected-head "$head" --expected-hash "$hash"
```

The command checks both values again before replacing the file. It changes only the selected project pin.
A stale review exits with code 2. Run reconcile again to see the new state.

## Review workflow

Run kb import-report report.json on a local finding/v1 report for the registered project's current HEAD.
Evidence lives in the local cache. Keep the input for re-import after deleting the cache.
Use kb search --project demo --files src/a.js,src/b.js --json to inspect applicable notes.
The legacy search flag --legacy bypasses evidence filtering and is intended for comparisons only.
Add --artifact kb://adr/demo to export a Studio answer. Store it under its hash with a .json suffix.
Keep this directory private because answers can contain Git diffs.

Preview with kb proposal proposal.json. Review both versions before passing --apply.
Set KB_REVIEW_AUTHOR for attribution. Retain the sibling decision JSON alongside the note in Git.
The note and receipt are separate files. Check for an orphan receipt after interruption.

KB_METRICS=1 enables local counters. Use kb metrics --since-ms 0 or kb metrics --clear.
The opt-in kb federate sources.json QUERY command accepts an array of id, type (personal or team),
vault, remote and allowed. Use a trusted local file. Each entry must point to a separate access domain.
Removing access excludes that source on subsequent searches. Indexes remain on local disk.

For experiments only, point KB_ADAPTERS_DIR at a trusted absolute directory containing cbm-client.mjs
and rerank.mjs. These are executable local modules. Use --graph with a registered project or --rerank
to reorder existing results. Omit both flags to disable extensions.
