# Baton

A local workspace that starts and drives Codex and Claude Code sessions on the person's own login through `baton run`, with handoff packets, redlines and an outcome ledger.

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
| `src/run/` | What `baton run` and `baton tui` share: gate keys and escaping (`gates.ts`), opening a driver (`open.ts`), the handoff trust check (`prompt.ts`) |
| `src/turns/` | Turn compiler: a pure fold of driver events into a snapshot plus numbered deltas, every text clipped |
| `src/cards/` | Card Store: gate and live cards in memory, turn, handoff and test cards in the ledger as paths, counts and status |
| `src/verbs/` | The person's own actions per repo (tests, verdicts, edits, driver, resume), for the shortcut panel |
| `src/tui/` | `baton tui`: pure reducer (`app.ts`) and renderer (`render.ts`), live sessions (`sessions.ts`), the terminal and key decoder (`screen.ts`) |
| `src/drivers/` | One long-lived child process per agent session: line-delimited JSON-RPC peer, the Codex `app-server` driver, and the Claude Code driver (Agent SDK); `instructions.ts` loads CLAUDE.md, @imports and .claude/rules in memory for it |
| `src/packet/` | Packet schema (zod), file format, line diff, `~~strike~~` extraction, store with revisions |
| `src/desk/` | accept and prepare actions |
| `src/commands/` | init, start, run, tui, test, handoff, lint, status |
| `scripts/` | Dependency allowlist |

## Rules

- **An agent starts only on the person's action.** Baton starts or messages an agent only when the person asks for that session in their own terminal. It never starts one on its own, in a loop, or from another agent's request, and it never answers an approval request itself: the person answers each one with a key (approval rules are planned and not built).
- **A key answers only the gate the person chose.** In `baton tui` a new gate never takes the selection, a gate the selection fell to needs Enter first, and pasted text is one `paste` key that answers nothing. Agent text reaches the terminal only through `visible()`.
- **Nothing else answers a gate.** Codex threads run with `approvalsReviewer: "user"`. The Claude Code driver loads no settings files (their allow rules, default mode and hooks approve calls before `canUseTool`), runs in `default` mode, sends every tool call but plain reads to `canUseTool` through a PreToolUse `ask` hook, and stops the turn if a tool runs without the person's answer.
- **Claude Code runs on the person's plan sign-in.** The driver uses the `claude` on PATH, removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_BASE_URL` from the child, and refuses any sign-in that is not a first-party Claude plan.
- **Project instructions load in memory only.** The Claude Code driver keeps `settingSources: []`; `src/drivers/instructions.ts` reads CLAUDE.md (git root to cwd), its @imports and `.claude/rules`, each inside the git root and under a byte cap, into the system prompt. Scoped rules go out as `additionalContext`, which never carries a permission decision. Nothing is written to disk or the ledger.
- **Identity comes from harness signals** (env vars set by Claude Code or Codex). Never add a flag or field that lets an agent type its vendor, model or session.
- **`baton accept` is the person's verdict.** It runs only with no harness signal and a terminal attached. A session with no signal and no terminal is recorded as `unknown`, never as the person.
- **Only packets Baton wrote on this machine are handoffs.** A packet tracked by git, or one with no ledger record, is refused by read, edit and lint.
- **Baton reads no vendor transcripts or history files.** Claude Code and Codex session files are the person's private data. What Baton knows about a session comes from the driver's live events and from its own ledger.
- **Sanitize before writing** test output and evidence: `src/lib/sanitize.ts` (drop `KEY=VALUE` lines, redact secrets, truncate).
- **Packets are local-only by default** (`.baton/handoffs/` is gitignored by `baton init`).
- **The ledger holds paths, hashes and counts**, never file contents or prompts. Card titles and prompts stay in memory; verbs grow only from the person's own actions (`isPerson`).
- **Bun only**, dependency budget in `scripts/check-deps.ts`. Pin exact versions. Strict TypeScript, no `any`. Biome formats TS and JSON only.
- No network listener and no model API calls.
- Prefer a real fixture over a mock. Add tests next to the behavior you change.

## Pinned versions

Bun 1.4.4, TypeScript 7.0.2, Biome 2.6.8, zod 4.6.7 (see `package.json`).
