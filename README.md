# Baton

A local workspace that starts and drives Codex and Claude Code sessions on your own login through `baton run`. Claude Code runs on your Claude plan sign-in, never an API key.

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
| `baton run "fix the failing test"`: start one Codex turn (or Claude Code with `--driver claude`), watch its events, answer each approval with one key (`--resume <id>`, `--handoff h-3`) | |
| `baton start`: where you stopped (branch, dirty files, last test, waiting handoffs) | `baton handoff read h-3` |
| `baton tui`: the inbox. Cards on the left (open gates, live and finished turns, waiting handoffs, failing tests), the selected one on the right. `n` types a prompt and Enter starts it, `a`/`d`/`c` answer the selected gate, digits run your own most used actions in this repo | |

While an inbox test runs, wait for its result before quitting with `q`, or press Ctrl-C to stop the test and quit. Interruptions leave the test result empty.

## First real handoff (practice repo)

```sh
bun link                                  # once, in this repo: puts `baton` on your PATH for agents too
bun run sandbox ~/code/baton-sandbox      # small practice repo with a two-part task, already `baton init`ed
```

1. In `~/code/baton-sandbox`, ask Claude Code: "Do parts 1 and 2 of TASK.md, commit, then write a handoff for part 3 with `baton handoff create`."
2. Run `baton handoff edit h-1`: strike an approach with `~~...~~` or tighten an acceptance criterion, and save.
3. Start Codex on it with `baton run --handoff h-1` (or `baton tui`), or tell Codex yourself: "Run `baton handoff read h-1` and continue from the packet."
4. Run `baton start`: once Codex has read the packet, h-1 no longer shows as waiting.

## Where things live

- `.baton/handoffs/` in each repo: packets and their revision history. **Gitignored by default.** Baton only serves packets it wrote on this machine, so a packet committed to git (say, in someone else's branch) is refused, whatever it claims.
- `~/.baton/ledger.sqlite` (or `$BATON_HOME`): the personal ledger. Paths, hashes, counts and short sanitized test notes. Never file contents or prompts.

See [AGENTS.md](AGENTS.md) for the module map and rules.
