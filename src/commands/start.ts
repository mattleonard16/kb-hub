import type { Ledger } from "../ledger/db.ts";
import { type Ctx, type Outcome, ok } from "../lib/context.ts";
import { dirtyFiles, tryGit } from "../lib/git.ts";
import { waitingHandoffs } from "../packet/store.ts";
import { requireRoot } from "./root.ts";
import type { TestRow } from "./test.ts";

function testLine(t: TestRow | null): string {
  if (!t) return "no tests recorded";
  return `${t.exit_code === 0 ? "passed" : "FAILED"} (${t.passed} passed, ${t.failed} failed) \`${t.cmd}\``;
}

/** `baton start`: where you stopped in this repo, from git and the ledger only. */
export function start(ctx: Ctx, db: Ledger): Outcome {
  const root = requireRoot(ctx);
  const branch = tryGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const head = tryGit(root, ["log", "-1", "--format=%h %s"]);
  const dirty = dirtyFiles(root).length;
  const test = db
    .query<TestRow, { repo: string }>(
      "SELECT * FROM test_results WHERE repo = $repo ORDER BY id DESC LIMIT 1",
    )
    .get({ repo: root });
  const waiting = waitingHandoffs(ctx, db, root);

  const text = [
    "Where you stopped",
    `  branch ${branch ?? "(none)"}, ${head ?? "no commits yet"}`,
    `  ${dirty} dirty file${dirty === 1 ? "" : "s"}`,
    `  tests: ${testLine(test)}`,
    ...(waiting.length
      ? waiting.map((w) => `  waiting handoff ${w.id}: ${w.goal || "(no goal yet)"}`)
      : ["  no waiting handoffs"]),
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
    },
    text,
  );
}
