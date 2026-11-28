import type { Ledger } from "../ledger/db.ts";
import { type Ctx, isPerson, type Outcome, ok } from "../lib/context.ts";
import { dirtyFiles, tryGit } from "../lib/git.ts";
import { waitingHandoffs } from "../packet/store.ts";
import { recentTypedLines, type TypedLine, type TypedLines } from "../sessions/claude.ts";
import { requireRoot } from "./root.ts";
import { ConfigError, configFailure, readConsent } from "./sessions.ts";
import type { TestRow } from "./test.ts";

const SHOWN = 5;
const REPEATED_SHOWN = 3;

export type Repeated = { text: string; sessions: number };

const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

/** Lines whose normalized form shows up in two or more different sessions. */
export function repeatedLines(lines: TypedLine[]): Repeated[] {
  const groups = new Map<string, { text: string; sessions: Set<string> }>();
  for (const l of lines) {
    const key = normalize(l.text);
    if (!key) continue;
    const g = groups.get(key) ?? { text: l.text, sessions: new Set<string>() };
    g.sessions.add(l.session);
    groups.set(key, g);
  }
  return [...groups.values()]
    .filter((g) => g.sessions.size >= 2)
    .map((g) => ({ text: g.text, sessions: g.sessions.size }))
    .sort((a, b) => b.sessions - a.sessions)
    .slice(0, REPEATED_SHOWN);
}

function testLine(t: TestRow | null): string {
  if (!t) return "no tests recorded";
  return `${t.exit_code === 0 ? "passed" : "FAILED"} (${t.passed} passed, ${t.failed} failed) \`${t.cmd}\``;
}

/** `baton start`: where you stopped, and, with consent, what you last said to Claude Code. */
export async function start(ctx: Ctx, db: Ledger): Promise<Outcome> {
  const root = requireRoot(ctx);
  let consent: "on" | "off";
  try {
    consent = readConsent(ctx, root);
  } catch (err) {
    if (err instanceof ConfigError) return configFailure(err);
    throw err;
  }

  const branch = tryGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const head = tryGit(root, ["log", "-1", "--format=%h %s"]);
  const dirty = dirtyFiles(root).length;
  const test = db
    .query<TestRow, { repo: string }>(
      "SELECT * FROM test_results WHERE repo = $repo ORDER BY id DESC LIMIT 1",
    )
    .get({ repo: root });
  const waiting = waitingHandoffs(ctx, db, root);

  // Typed lines come from private transcripts: only the person sees them, never an agent.
  const show = consent === "on" && isPerson(ctx);
  const typed: TypedLines = show
    ? await recentTypedLines(ctx, root)
    : { lines: [], sessionsRead: 0, skipped: 0 };
  const said = typed.lines.slice(0, SHOWN);
  const repeated = show ? repeatedLines(typed.lines) : [];

  const text = [
    "Where you stopped",
    `  branch ${branch ?? "(none)"}, ${head ?? "no commits yet"}`,
    `  ${dirty} dirty file${dirty === 1 ? "" : "s"}`,
    `  tests: ${testLine(test)}`,
    ...(waiting.length
      ? waiting.map((w) => `  waiting handoff ${w.id}: ${w.goal || "(no goal yet)"}`)
      : ["  no waiting handoffs"]),
    "",
    show
      ? "What you said last (from your private Claude Code transcripts; read now, not stored)"
      : "What you said last",
    ...(consent === "off"
      ? ["  session context is off (turn on with: baton sessions on)"]
      : !show
        ? ["  private: shown only to the person, in their own terminal"]
        : said.length
          ? said.map((l) => `  ${l.at.slice(0, 10)} ${l.session}  ${l.text}`)
          : ["  no recent Claude Code sessions for this repo"]),
    ...(repeated.length
      ? [
          "",
          "Said in more than one session",
          ...repeated.map((r) => `  ${r.sessions} sessions  ${r.text}`),
        ]
      : []),
  ].join("\n");

  return ok(
    {
      repo: root,
      where_you_stopped: {
        branch,
        head,
        dirty_files: dirty,
        last_test: test && {
          cmd: test.cmd,
          exit_code: test.exit_code,
          passed: test.passed,
          failed: test.failed,
        },
        waiting_handoffs: waiting,
      },
      what_you_said_last: said,
      said_in_more_than_one_session: repeated,
      sessions: consent,
      sessionsRead: typed.sessionsRead,
      skipped: typed.skipped,
    },
    text,
  );
}
