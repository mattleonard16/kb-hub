import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { handoffCreate, handoffEdit } from "../src/commands/handoff.ts";
import { type RunArgs, runAgent } from "../src/commands/run.ts";
import { runTest } from "../src/commands/test.ts";
import { accept } from "../src/desk/actions.ts";
import { ClaudeSession } from "../src/drivers/claude.ts";
import { MAX_VERBS, recordVerb, topVerbs, type Verb, verbAction } from "../src/verbs/store.ts";
import { FakeClaude } from "./fake-claude.ts";
import { CLAUDE_ENV, ctxFor, memLedger, tempDir, tempRepo } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const at = (s: number) => new Date(Date.UTC(2026, 10, 27, 12, 0, s));

function verbRows(db: ReturnType<typeof memLedger>) {
  return db.query("SELECT kind, arg, count FROM verbs ORDER BY kind, arg").all();
}

describe("verb store", () => {
  test("counts repeats and orders by count, then recency; topVerbs honors the limit", () => {
    const db = memLedger();
    recordVerb(db, "/r", "test", "bun test", at(1));
    recordVerb(db, "/r", "run", "claude", at(2));
    recordVerb(db, "/r", "test", "bun test", at(3));
    recordVerb(db, "/r", "edit", "", at(4));
    expect(topVerbs(db, "/r").map((v) => [v.kind, v.arg, v.count])).toEqual([
      ["test", "bun test", 2],
      ["edit", "", 1],
      ["run", "claude", 1],
    ]);
    expect(topVerbs(db, "/r", 2)).toHaveLength(2);
    expect(topVerbs(db, "/other")).toEqual([]);
  });

  test("prune keeps MAX_VERBS rows per repo, drops the least used then oldest, and spares other repos", () => {
    const db = memLedger();
    recordVerb(db, "/other", "test", "keep", at(0));
    recordVerb(db, "/r", "test", "popular", at(1));
    recordVerb(db, "/r", "test", "popular", at(2));
    for (let i = 0; i < MAX_VERBS + 5; i++) recordVerb(db, "/r", "test", `cmd-${i}`, at(10 + i));
    const rows = db.query("SELECT arg FROM verbs WHERE repo = '/r'").all() as { arg: string }[];
    const args = rows.map((r) => r.arg);
    expect(args).toHaveLength(MAX_VERBS);
    expect(args).toContain("popular");
    expect(args).not.toContain("cmd-0");
    expect(args).toContain(`cmd-${MAX_VERBS + 4}`);
    expect(db.query("SELECT COUNT(*) AS n FROM verbs WHERE repo = '/other'").get()).toEqual({
      n: 1,
    });
  });

  test("a new verb enters a full table of more used verbs, which drops its least used", () => {
    const db = memLedger();
    for (let i = 0; i < MAX_VERBS; i++) {
      recordVerb(db, "/r", "test", `old-${i}`, at(i));
      recordVerb(db, "/r", "test", `old-${i}`, at(i));
    }
    recordVerb(db, "/r", "run", "claude", at(100));
    const args = (
      db.query("SELECT arg FROM verbs WHERE repo = '/r'").all() as { arg: string }[]
    ).map((r) => r.arg);
    expect(args).toHaveLength(MAX_VERBS);
    expect(args).toContain("claude");
    expect(args).not.toContain("old-0");
  });

  test("a row with a bad kind is skipped on read", () => {
    const db = memLedger();
    recordVerb(db, "/r", "test", "good", at(1));
    db.exec("PRAGMA ignore_check_constraints = ON");
    db.exec("INSERT INTO verbs VALUES ('/r', 'bogus', '', 9, '2026-11-27T12:00:00.000Z')");
    db.exec("PRAGMA ignore_check_constraints = OFF");
    expect(topVerbs(db, "/r").map((v) => v.kind)).toEqual(["test"]);
  });

  test("arg is clipped to 500 characters", () => {
    const db = memLedger();
    recordVerb(db, "/r", "test", "x".repeat(900), at(1));
    expect(topVerbs(db, "/r")[0]?.arg).toHaveLength(500);
  });
});

describe("baton test", () => {
  test("records the cmd string stored in test_results, for a passing and a failing command", async () => {
    const repo = tempRepo();
    dirs.push(repo);
    const db = memLedger();
    const person = ctxFor(repo);
    await runTest(person, db, ["sh", "-c", "exit 0"], true);
    await runTest(person, db, ["sh", "-c", "exit 1"], true);
    const stored = (db.query("SELECT cmd FROM test_results ORDER BY id").all() as { cmd: string }[])
      .map((r) => r.cmd)
      .sort();
    const verbs = topVerbs(db, realpathSync(repo));
    expect(verbs.map((v) => v.kind)).toEqual(["test", "test"]);
    expect(verbs.map((v) => (JSON.parse(v.arg) as string[]).join(" ")).sort()).toEqual(stored);
    expect(verbs.map((v) => JSON.parse(v.arg)).sort()).toEqual([
      ["sh", "-c", "exit 0"],
      ["sh", "-c", "exit 1"],
    ]);
  });

  test("a command that prints more than the output cap still records a result within the tail limit", async () => {
    const repo = tempRepo();
    dirs.push(repo);
    const db = memLedger();
    const out = await runTest(
      ctxFor(repo),
      db,
      ["sh", "-c", "yes 0123456789 | head -n 2000000"],
      true,
      "ignore",
    );
    expect(out.code).toBe(0);
    const row = db.query("SELECT output_tail FROM test_results").get() as { output_tail: string };
    expect(Buffer.byteLength(row.output_tail)).toBeLessThanOrEqual(4096);
    expect(row.output_tail).toContain("0123456789");
  });

  test("stdin ignore lets a command that reads stdin finish", async () => {
    const repo = tempRepo();
    dirs.push(repo);
    const out = await runTest(
      ctxFor(repo),
      memLedger(),
      ["sh", "-c", "read x; echo got"],
      true,
      "ignore",
    );
    expect(out.code).toBe(0);
  });

  test("inside an agent session or with no terminal it records nothing", async () => {
    const repo = tempRepo();
    dirs.push(repo);
    const db = memLedger();
    await runTest(ctxFor(repo, CLAUDE_ENV), db, ["sh", "-c", "exit 0"], true);
    await runTest(ctxFor(repo, {}, ":memory:", false), db, ["sh", "-c", "exit 0"], true);
    expect(verbRows(db)).toEqual([]);
  });
});

describe("verbAction", () => {
  const verb = (kind: Verb["kind"], arg: string): Verb => ({ kind, arg, count: 1, lastUsed: "" });

  test("a test verb runs its argv, a run verb opens a driver, a resume verb carries the session id", () => {
    expect(verbAction(verb("test", JSON.stringify(["bun", "test"])))).toEqual({
      type: "test",
      argv: ["bun", "test"],
      label: "test: bun test",
    });
    expect(verbAction(verb("run", "claude"))).toEqual({
      type: "run",
      driver: "claude",
      label: "new claude session",
    });
    expect(verbAction(verb("resume", "codex 0123456789abc"))).toEqual({
      type: "resume",
      driver: "codex",
      sessionId: "0123456789abc",
      label: "resume codex 01234567",
    });
  });

  test("accept, reject and edit are counted but not runnable", () => {
    for (const kind of ["accept", "reject", "edit"] as const) {
      expect(verbAction(verb(kind, ""))).toBeUndefined();
    }
  });

  test("an old non-JSON test arg, an empty argv and a bad driver are not runnable", () => {
    expect(verbAction(verb("test", "bun test"))).toBeUndefined();
    expect(verbAction(verb("test", "[]"))).toBeUndefined();
    expect(verbAction(verb("run", "gemini"))).toBeUndefined();
    expect(verbAction(verb("resume", "gemini abc"))).toBeUndefined();
    expect(verbAction(verb("resume", "claude"))).toBeUndefined();
  });
});

describe("handoff verbs", () => {
  const FIELDS = { goal: "g", acceptance: ["a"], next: "n", observation: ["o"] };

  test("accept and --reject record their own verbs with no argument", () => {
    const repo = tempRepo();
    dirs.push(repo);
    const db = memLedger();
    const person = ctxFor(repo);
    handoffCreate(ctxFor(repo, CLAUDE_ENV), db, FIELDS);
    handoffCreate(ctxFor(repo, CLAUDE_ENV), db, FIELDS);
    expect(accept(person, db, "h-1").code).toBe(0);
    expect(accept(person, db, "h-2", { reject: true }).code).toBe(0);
    expect(verbRows(db)).toEqual([
      { kind: "accept", arg: "", count: 1 },
      { kind: "reject", arg: "", count: 1 },
    ]);
  });

  test("a refused accept records nothing", async () => {
    const repo = tempRepo();
    dirs.push(repo);
    const db = memLedger();
    const agent = ctxFor(repo, CLAUDE_ENV);
    handoffCreate(agent, db, FIELDS);
    expect(accept(agent, db, "h-1").code).toBe(1);
    expect((await run(["accept", "h-1"], agent, db)).code).toBe(1);
    expect(verbRows(db)).toEqual([]);
  });

  test("a saved handoff edit records edit; an unchanged one does not", () => {
    const repo = tempRepo();
    dirs.push(repo);
    const db = memLedger();
    const person = ctxFor(repo);
    handoffCreate(person, db, FIELDS);
    const path = join(repo, ".baton/handoffs/h-1.md");
    const file = join(repo, "same.md");
    writeFileSync(file, readFileSync(path, "utf8"));
    expect(handoffEdit(person, db, "h-1", { file }).code).toBe(0);
    expect(verbRows(db)).toEqual([]);
    writeFileSync(file, readFileSync(path, "utf8").replace("goal: g", "goal: g2"));
    expect(handoffEdit(person, db, "h-1", { file }).code).toBe(0);
    expect(verbRows(db)).toEqual([{ kind: "edit", arg: "", count: 1 }]);
  });
});

describe("baton run verbs", () => {
  const PROMPT = "secret-prompt-words";

  async function runClaude(args: Partial<RunArgs> = {}, agentEnv: Record<string, string> = {}) {
    const repo = tempRepo();
    const scratch = tempDir("baton-verbs-");
    dirs.push(repo, scratch);
    const ctx = ctxFor(repo, agentEnv);
    const db = memLedger();
    const fake = new FakeClaude();
    const outcome = await runAgent(
      ctx,
      db,
      { words: [PROMPT], json: false, driver: "claude", ...args },
      {
        out: () => undefined,
        keys: async () => "a",
        open: (_driver, start) =>
          new ClaudeSession({
            ...start,
            executable: "claude",
            query: fake.query,
            closeTimeoutMs: 200,
          }),
      },
    );
    return { outcome, db, root: realpathSync(repo) };
  }

  test("records run with the driver, and never the prompt", async () => {
    const { db, root } = await runClaude();
    expect(topVerbs(db, root).map((v) => `${v.kind} ${v.arg}`)).toEqual(["run claude"]);
    expect(JSON.stringify(db.query("SELECT * FROM verbs").all())).not.toContain(PROMPT);
  });

  test("with --resume it also records resume with the driver and session id", async () => {
    const { db, root } = await runClaude({ resume: "sess-1" });
    expect(
      topVerbs(db, root)
        .map((v) => `${v.kind} ${v.arg}`)
        .sort(),
    ).toEqual(["resume claude sess-1", "run claude"]);
    expect(JSON.stringify(db.query("SELECT * FROM verbs").all())).not.toContain(PROMPT);
  });

  test("a refused run inside an agent session records nothing", async () => {
    const { outcome, db } = await runClaude({}, CLAUDE_ENV);
    expect(outcome.code).toBe(1);
    expect(verbRows(db)).toEqual([]);
  });
});
