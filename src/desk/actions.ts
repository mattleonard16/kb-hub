import { relative } from "node:path";
import type { CreateFlags } from "../commands/handoff.ts";
import { requireRoot } from "../commands/root.ts";
import type { TestRow } from "../commands/test.ts";
import type { Ledger } from "../ledger/db.ts";
import { type Ctx, invalid, isPerson, type Outcome, ok, UsageError } from "../lib/context.ts";
import { sanitize } from "../lib/sanitize.ts";
import { createPacket, isHandoffId, latestRepoRun } from "../packet/store.ts";
import { handoffInstruction } from "../run/prompt.ts";
import { recordVerb } from "../verbs/store.ts";

/**
 * `baton accept <card>`: the person's verdict on a handoff. Refused inside an
 * agent session, because an agent grading its own work is exactly what the ledger avoids.
 */
export function accept(
  ctx: Ctx,
  db: Ledger,
  card: string | undefined,
  opts: { reject?: boolean; note?: string | undefined } = {},
): Outcome {
  if (!card) throw new UsageError("usage: baton accept <card> [--reject] [--note text]");
  if (!isPerson(ctx)) {
    return invalid(
      { ok: false, reason: ctx.identity.agent ? "agent-session" : "no-terminal" },
      "baton: accept records the person's verdict, so it only runs in your own terminal, not inside an agent session or a script.",
    );
  }
  const root = requireRoot(ctx);
  if (!isHandoffId(card)) throw new UsageError(`not a handoff id: ${card}`);
  const exists = db
    .query<{ n: number }, { repo: string; id: string }>(
      "SELECT COUNT(*) AS n FROM handoffs WHERE repo = $repo AND id = $id",
    )
    .get({ repo: root, id: card });
  if (!exists?.n) return invalid({ ok: false }, `baton: no handoff ${card}`);
  const accepted = !opts.reject;
  db.query(
    `INSERT INTO verdicts (repo, target_kind, target, accepted, note, recorded)
     VALUES ($repo, 'handoff', $target, $accepted, $note, $now)`,
  ).run({
    repo: root,
    target: card,
    accepted: accepted ? 1 : 0,
    note: opts.note ?? null,
    now: ctx.now().toISOString(),
  });
  recordVerb(db, root, accepted ? "accept" : "reject", "", ctx.now());
  return ok(
    { ok: true, kind: "handoff", target: card, accepted },
    `baton: ${accepted ? "accepted" : "rejected"} handoff ${card}`,
  );
}

function lastTest(db: Ledger, root: string): TestRow | null {
  return db
    .query<TestRow, { repo: string }>(
      "SELECT * FROM test_results WHERE repo = $repo ORDER BY id DESC LIMIT 1",
    )
    .get({ repo: root });
}

function observationFrom(t: TestRow): string {
  const tail = t.output_tail
    .split("\n")
    .filter((l) => l.trim())
    .slice(-8)
    .join("\n");
  return sanitize(
    `\`${t.cmd}\` ${t.exit_code === 0 ? "passed" : "failed"} (${t.passed} passed, ${t.failed} failed) at ${t.commit?.slice(0, 7) ?? "no commit"}${t.dirty ? " with uncommitted changes" : ""}.\n${tail}`,
    1024,
  );
}

/**
 * `baton prepare handoff`: writes a packet pre-filled from the ledger, with TODO placeholders
 * for what only a person or agent can say. It never contacts an agent; it prints the line
 * for the person to give one.
 */
export function prepareHandoff(ctx: Ctx, db: Ledger, flags: CreateFlags): Outcome {
  const root = requireRoot(ctx);
  const test = lastTest(db, root);
  const data: Record<string, unknown> = {
    goal: flags.goal ?? "TODO: what the next agent should achieve",
    state: flags.state ?? "in-progress",
    acceptance: flags.acceptance?.length ? flags.acceptance : ["TODO: a checkable criterion"],
    next_step: flags.next ?? "TODO: the first thing the next agent should do",
    test_observations: flags.observation?.length
      ? flags.observation
      : test
        ? [observationFrom(test)]
        : ["TODO: what the tests showed (no `baton test` run recorded yet)"],
  };
  const verify = flags.verify ?? test?.cmd;
  if (verify) data.verify_cmd = verify;
  if (flags["dead-end"]?.length) data.dead_ends = flags["dead-end"];
  if (flags.decision?.length) data.decisions = flags.decision;
  if (flags.constraint?.length) data.constraints = flags.constraint;
  const result = createPacket(ctx, db, root, data, flags.body ?? "", {
    draft: true,
    fromRun: latestRepoRun(db, root),
  });
  if (!result.ok) return invalid({ ok: false, issues: result.issues }, result.issues.join("\n"));
  const rel = relative(root, result.path);
  const todo = result.issues.length > 0;
  const lines = [`baton: wrote ${rel}`];
  if (todo) lines.push(`Fill in the TODO fields first: baton handoff edit ${result.id}`);
  const instruction = handoffInstruction(result.id);
  lines.push(`Then give the next agent: ${instruction}`);
  return ok(
    {
      ok: true,
      id: result.id,
      path: rel,
      needs: result.issues,
      instruction,
    },
    lines.join("\n"),
  );
}
