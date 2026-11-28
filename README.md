# Baton

A local workspace that starts and drives Codex sessions on your own login today through `baton run`. A Claude Code driver is planned and not built.

You coordinate agents by triaging and editing shared artifacts, not by retyping context into chat windows:

- **Handoff packets** let any agent pick up another agent's work without you re-explaining it.
- **Redline-as-Prompt:** you edit the packet (`~~strike~~` an approach, tighten acceptance criteria), and the saved diff is what the next agent reads first.
- **An outcome ledger** records what each agent wrote, tested and handed off, graded by real test runs, so you can later see which agent or pairing actually works.

**An agent starts only on your action.** Baton starts or messages an agent only when you ask for that session in your own terminal. It never starts one on its own, in a loop, or from another agent's request, and it never answers an approval request itself: you answer each one with a key (approval rules are planned and not built).

## Quick start

```sh
bun install --frozen-lockfile        # needs Bun 1.4.4+; an older Bun fails here instead of rewriting bun.lock
bun run check                        # deps allowlist, typecheck, lint, tests
cd ~/code/your-repo
bun ~/code/kb-hub/src/cli.ts init    # .baton/, .gitignore, AGENTS.md/CLAUDE.md section
alias baton="bun ~/code/kb-hub/src/cli.ts"   # or: bun run build, then put dist/baton on PATH
```

Then, day to day:

| You (the person) | Agents |
| --- | --- |
| `baton accept h-2`: your verdict on a handoff | `baton test -- bun test` |
| `baton prepare handoff`, then `baton handoff edit h-3` to fill and redline it | `baton handoff create --goal ... --acceptance ... --next ... --observation ...` |
| `baton run "fix the failing test"`: start one Codex turn, watch its events, answer each approval with one key (`--resume <id>`, `--handoff h-3`) | |
| `baton start`: where you stopped, plus what you last typed to Claude Code if you opted in | `baton handoff read h-3` |
| `baton sessions on\|off\|status`: your opt-in, per repo, to let Baton read the lines you typed in your private Claude Code transcripts (off by default; shown only to you, never to an agent; stores nothing) | |

## Where things live

- `.baton/handoffs/` in each repo: packets and their revision history. **Gitignored by default.** Baton only serves packets it wrote on this machine, so a packet committed to git (say, in someone else's branch) is refused, whatever it claims.
- `~/.baton/ledger.sqlite` (or `$BATON_HOME`): the personal ledger. Paths, hashes, counts and short sanitized test notes. Never file contents or prompts.

See [AGENTS.md](AGENTS.md) for the module map and rules.
