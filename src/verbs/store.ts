import { z } from "zod";
import type { Ledger } from "../ledger/db.ts";
import type { Driver } from "../run/open.ts";

export type VerbKind = "test" | "run" | "resume" | "accept" | "reject" | "edit";
export type Verb = { kind: VerbKind; arg: string; count: number; lastUsed: string };

/** Rows kept per repo. */
export const MAX_VERBS = 50;
const MAX_ARG = 500;

const VerbRow = z.object({
  kind: z.enum(["test", "run", "resume", "accept", "reject", "edit"]),
  arg: z.string(),
  count: z.number().int(),
  last_used: z.string(),
});

/**
 * Counts one action the person took. Callers check isPerson first: the table must grow only
 * from the person's own actions. Never pass a prompt or file contents as `arg`.
 */
export function recordVerb(db: Ledger, repo: string, kind: VerbKind, arg: string, now: Date): void {
  db.transaction(() => {
    db.query(
      `INSERT INTO verbs (repo, kind, arg, count, last_used) VALUES ($repo, $kind, $arg, 1, $now)
       ON CONFLICT (repo, kind, arg) DO UPDATE SET count = count + 1, last_used = excluded.last_used`,
    ).run({ repo, kind, arg: arg.slice(0, MAX_ARG), now: now.toISOString() });
    // The verb just used always stays, or a full table of older favorites would drop every
    // new verb on its first use and the panel could never learn one.
    db.query(
      `DELETE FROM verbs WHERE repo = $repo AND NOT (kind = $kind AND arg = $arg) AND rowid NOT IN (
         SELECT rowid FROM verbs WHERE repo = $repo AND NOT (kind = $kind AND arg = $arg)
         ORDER BY count DESC, last_used DESC LIMIT $keep)`,
    ).run({ repo, kind, arg: arg.slice(0, MAX_ARG), keep: MAX_VERBS - 1 });
  })();
}

const Argv = z.array(z.string()).nonempty();
const Drivers = z.enum(["claude", "codex"]);

export type VerbAction =
  | { type: "test"; argv: string[]; label: string }
  | { type: "run"; driver: Driver; label: string }
  | { type: "resume"; driver: Driver; sessionId: string; label: string };

/** What the panel can run for a verb; accept, reject and edit are only counted. */
export function verbAction(verb: Verb): VerbAction | undefined {
  if (verb.kind === "test") {
    let json: unknown;
    try {
      json = JSON.parse(verb.arg);
    } catch {
      return undefined;
    }
    const argv = Argv.safeParse(json);
    return argv.success
      ? { type: "test", argv: argv.data, label: `test: ${argv.data.join(" ")}` }
      : undefined;
  }
  if (verb.kind === "run") {
    const driver = Drivers.safeParse(verb.arg);
    return driver.success
      ? { type: "run", driver: driver.data, label: `new ${driver.data} session` }
      : undefined;
  }
  if (verb.kind === "resume") {
    const [name, sessionId, ...extra] = verb.arg.split(" ");
    const driver = Drivers.safeParse(name);
    if (!driver.success || !sessionId || extra.length > 0) return undefined;
    return {
      type: "resume",
      driver: driver.data,
      sessionId,
      label: `resume ${driver.data} ${sessionId.slice(0, 8)}`,
    };
  }
  return undefined;
}

/** The person's most used actions in this repo, most used first, then most recent. */
export function topVerbs(db: Ledger, repo: string, limit = 9): Verb[] {
  const rows = db
    .query<unknown, { repo: string }>(
      "SELECT kind, arg, count, last_used FROM verbs WHERE repo = $repo ORDER BY count DESC, last_used DESC",
    )
    .all({ repo });
  const verbs: Verb[] = [];
  for (const raw of rows) {
    const row = VerbRow.safeParse(raw);
    if (!row.success) continue;
    verbs.push({
      kind: row.data.kind,
      arg: row.data.arg,
      count: row.data.count,
      lastUsed: row.data.last_used,
    });
    if (verbs.length === limit) break;
  }
  return verbs;
}
