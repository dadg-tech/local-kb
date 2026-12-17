---
name: kb
description: "Local multi-repo knowledge and context routing (L0 -> L1 -> L2) via the `kb` MCP server or CLI. Use for cross-repo context, shared contracts, architecture decisions, project gotchas, freshness checks, and durable captures."
---

# Local KB Routing & Memory Protocol

Use the `kb` MCP tools (`kb_route`, `kb_search`, `kb_read`, `kb_capture`, `kb_sync`) or the `kb` CLI for durable multi-repo knowledge. Pair them with a live code graph or source search for L2 details. Never dump whole vault files or raw prose into the main thread.

## 1. Progressive Disclosure (L0 -> L1 -> L2)

| Layer | Call | Purpose & Budget |
| --- | --- | --- |
| **L0 — Route** | `kb_route(query, project?)` / `kb route "<query>"` | Start here for cross-repo or unfamiliar scope. Returns ranked project cards, `cbm_project`, `abs_path`, candidate `kb://` URIs, and active project lessons (gotcha cues) when `project` is set. |
| **L1 — Search & Read** | `kb_search(query, project?, kind?, tags?)` -> `kb_read(uri, format="card"\|"section"\|"capsule")` | `kb_search` returns pointers, freshness, and token counts only. Escalate selectively: `card` for a full note, `section` for one heading, `capsule` for a compact handoff. |
| **L2 — Live Code** | Source search, AST graph, or `codebase-memory-mcp` using `cbm_project` from L0/L1 | Fetch exact symbols, call graphs, and file snippets on demand. Avoid reading whole source files. |

## 2. Tool & CLI Quick Reference

| MCP Tool | CLI Equivalent | Key Parameters |
| --- | --- | --- |
| `kb_route` | `kb route "<query>"` | `query`, `project?`, `max_tokens?` |
| `kb_search` | `kb search "<query>"` | `query`, `project?`, `kind?` (`project`\|`contract`\|`adr`\|`gotcha`), `tags?`, `limit?`, `hybrid?` |
| `kb_read` | `kb read <uri> --format card` | `uri` (`kb://...`), `format` (`card`\|`section`\|`capsule`), `section?` |
| `kb_capture` | `kb capture ...` | `kind`, `title`, `summary?`, `body`, `cue?`, `lesson?`, `evidence?`, `projects?`, `tags?`, `watched_paths?`, `supersedes?` |
| `kb_sync` | `kb sync` / `kb gc --cbm --apply` | `mode` (`incremental`\|`status`\|`gc_cbm`\|`embed`), `dry_run?`, `write_catalog?`, `discover?`, `force?` |

CLI-only commands:

- `kb init [dir]` — scaffold a starter vault with `projects/`, `contracts/`, `adr/`, `gotchas/`, `registry.yaml`, and lint-clean example notes.
- `kb add <repo-path>` — register a canonical git repository in `registry.yaml` and generate its project card.
- `kb lint [file]` (or `kb check [file]`) — run the `/no-prose` linter over the vault or one note.
- `kb probe [--spec <file>] [--init <file>]` — evaluate retrieval presets on recall, MRR, cue hit rate, and token cost.
- `kb embed [--force]` — build optional sqlite-vec embeddings for hybrid search.

## 3. Handoff Protocol

When handing work to another agent or session:

1. Resolve scope first with `kb_route` / `kb_search` or `kb_read(uri, format="capsule")`.
2. Pass pointers only: `kb://` URIs, absolute paths, and project slugs.
3. Let the worker fetch `card`, `section`, or capsule details on demand. Do not inline long vault notes in prompts.

```text
KB pointers: uri=kb://projects/<slug> | abs_path=<path> | project=<slug>
```

## 4. Capture Discipline

Capture only durable, non-code truth:

- **project** — ownership, invariants, boundaries, entry points for a repository.
- **contract** — shared env vars, ports, queue names, wire formats, and auth rules between repos.
- **adr** — accepted decision, rejected options, and constraints.
- **gotcha** — empirical pitfall with a trigger (`cue`), actionable rule (`lesson`/`summary`), and observable proof (`evidence`).

Never capture code, type definitions, schema dumps, or `package.json` script listings — anything a code graph or `git` can derive on demand. Never bloat `AGENTS.md` with cross-repo prose.

**Strict `/no-prose`**: bullets, tables, exact paths, symbol names, commands, and `watched_paths`. Zero narrative filler.

**Gotcha experience triad**: `kb_capture` rejects `gotcha` notes missing `cue` (trigger, <= 240 chars) or `evidence` (error, log, commit, or `file:line`, <= 400 chars). `lesson` fills `summary` when omitted. Search indexes and boosts `cue`, so `kb_route` and `kb_search` surface matching lessons on demand.

## 5. Anti-Drift

- Every capture records the current git `HEAD` of each linked project in `verified_commits`.
- When `freshness` reports `drifted`, re-verify each `watched_paths` entry in live code before trusting the note, then refresh it with `kb_capture --update`.
- Run `kb sync --write-catalog` after bulk vault edits, and `kb lint` before committing notes.
- For hybrid recall, run `kb embed` once and use `kb search ... --hybrid` or `KB_HYBRID=1`.
