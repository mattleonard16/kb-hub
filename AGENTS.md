# Baton

A local workspace that starts and drives Codex sessions on the person's own login today through `baton run`, with handoff packets, redlines and an outcome ledger. A Claude Code driver is planned and not built.

## Commands

| Command | What it does |
| --- | --- |
| `bun install` | Install (CI uses `bun install --frozen-lockfile`) |
| `bun run check` | Dependency allowlist, typecheck, lint, tests. **Run before finishing any change.** |
| `bun test` | Tests only |
| `bun run baton <command>` | Run the CLI from source (`bun run baton help`) |
| `bun run build` | Single binary at `dist/baton` |

Every CLI command takes `--json`. Exit codes: 0 ok, 1 validation failed (including a failing `baton test`), 2 usage error.

## Module map

| Path | Job |
| --- | --- |
| `src/cli.ts` | Argument parsing and dispatch (`run()` is what tests drive) |
| `src/lib/` | Context (cwd, ledger home, env, identity, clock), git helpers, identity from harness env, sanitize, secrets |
| `src/ledger/` | `bun:sqlite` schema (append-only migrations) and run upsert keyed on (vendor, session) |
| `src/sessions/` | Reader for the person's typed lines in recent Claude Code transcripts (opt-in, read-only) |
| `src/drivers/` | One long-lived child process per agent session: line-delimited JSON-RPC peer and the Codex `app-server` driver |
| `src/packet/` | Packet schema (zod), file format, line diff, `~~strike~~` extraction, store with revisions |
| `src/desk/` | accept and prepare actions |
| `src/commands/` | init, start, sessions, run, test, handoff, lint, status |
| `scripts/` | Dependency allowlist |

## Rules

- **An agent starts only on the person's action.** Baton starts or messages an agent only when the person asks for that session in their own terminal. It never starts one on its own, in a loop, or from another agent's request, and it never answers an approval request itself: the person answers each one with a key (approval rules are planned and not built).
- **Identity comes from harness signals** (env vars set by Claude Code or Codex). Never add a flag or field that lets an agent type its vendor, model or session.
- **`baton accept` is the person's verdict.** It runs only with no harness signal and a terminal attached. A session with no signal and no terminal is recorded as `unknown`, never as the person.
- **Only packets Baton wrote on this machine are handoffs.** A packet tracked by git, or one with no ledger record, is refused by read, edit and lint.
- **Session reading is the person's opt-in, per repo.** Off by default; only the person can turn it on (`baton sessions on`, same check as `accept`). Claude Code transcripts are private: say so wherever the feature is offered or its output is shown. It reads typed lines only (no tool output, no content marked as pasted), sanitizes them, shows them only to the person (never to an agent, not even with consent on), and stores none of it, so the ledger rule below still holds.
- **Sanitize before writing** test output and evidence: `src/lib/sanitize.ts` (drop `KEY=VALUE` lines, redact secrets, truncate).
- **Packets are local-only by default** (`.baton/handoffs/` is gitignored by `baton init`).
- **The ledger holds paths, hashes and counts**, never file contents or prompts.
- **Bun only**, dependency budget in `scripts/check-deps.ts`. Pin exact versions. Strict TypeScript, no `any`. Biome formats TS and JSON only.
- No network listener and no model API calls.
- Prefer a real fixture over a mock. Add tests next to the behavior you change.

## Pinned versions

Bun 1.4.4, TypeScript 7.0.2, Biome 2.6.8, zod 4.6.7 (see `package.json`).
