import { describe, expect, test } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { handoffCreate, lint } from "../src/commands/handoff.ts";
import { AGENT_SECTION, IGNORED, init, upsertSection } from "../src/commands/init.ts";
import { runTest } from "../src/commands/test.ts";
import { accept, prepareHandoff } from "../src/desk/actions.ts";
import { waitingHandoffs } from "../src/packet/store.ts";
import { CLAUDE_ENV, CODEX_ENV, cleanEnv, ctxFor, memLedger, sh, tempRepo } from "./helpers.ts";

/** A repo where an agent ran a passing test, then a failing one. */
async function deskWithWork() {
  const repo = tempRepo();
  const db = memLedger();
  const agent = ctxFor(repo, CLAUDE_ENV);
  const person = ctxFor(repo);
  const suite = [
    "sh",
    "-c",
    "if [ -f fail ]; then echo ' 1 pass'; echo ' 1 fail'; exit 1; fi; echo ' 2 pass'",
  ];
  await runTest(agent, db, suite, true);
  writeFileSync(join(repo, "fail"), "");
  await runTest(agent, db, suite, true);
  return { repo, db, agent, person };
}

const FIELDS = { goal: "g", acceptance: ["a"], next: "n", observation: ["1 fail"] };

describe("accept", () => {
  test("records the person's verdict and removes the handoff from the waiting list", async () => {
    const { repo, db, agent, person } = await deskWithWork();
    handoffCreate(agent, db, FIELDS);
    const root = realpathSync(repo);
    expect(waitingHandoffs(person, db, root)).toEqual([{ id: "h-1", goal: "g" }]);
    expect(accept(person, db, "h-1").code).toBe(0);
    expect(waitingHandoffs(person, db, root)).toEqual([]);
    expect(db.query("SELECT target_kind, accepted FROM verdicts").get()).toEqual({
      target_kind: "handoff",
      accepted: 1,
    });
  });

  test("is refused inside an agent session", async () => {
    const { db, agent } = await deskWithWork();
    handoffCreate(agent, db, FIELDS);
    expect(accept(agent, db, "h-1").code).toBe(1);
    expect(db.query("SELECT COUNT(*) AS n FROM verdicts").get()).toEqual({ n: 0 });
  });

  test("an unknown handoff is a validation failure", async () => {
    const { db, person } = await deskWithWork();
    expect(accept(person, db, "h-9").code).toBe(1);
  });

  test("a commit-style id is a usage error", async () => {
    const { db, person } = await deskWithWork();
    expect((await run(["accept", "c-1a2b3c4"], person, db)).code).toBe(2);
  });
});

describe("prepare", () => {
  test("handoff is pre-filled from the ledger and fails lint until TODOs are filled", async () => {
    const { repo, db, person } = await deskWithWork();
    const out = prepareHandoff(person, db, {});
    expect(out.code).toBe(0);
    expect(out.text).toContain("Run `baton handoff read h-1` and continue from the packet.");
    const text = readFileSync(join(repo, ".baton/handoffs/h-1.md"), "utf8");
    expect(text).toContain("vendor: claude-code");
    expect(text).toContain("verify_cmd:");
    expect(text).toContain("1 passed, 1 failed");
    expect(lint(person, db, ["h-1"]).code).toBe(1);
  });

  test("prepare never starts a process other than git", async () => {
    const { db, person } = await deskWithWork();
    const spawned: string[] = [];
    const original = Bun.spawnSync;
    Bun.spawnSync = ((cmd: string[], opts: unknown) => {
      spawned.push(cmd[0] ?? "");
      return (original as (c: string[], o: unknown) => ReturnType<typeof Bun.spawnSync>)(cmd, opts);
    }) as typeof Bun.spawnSync;
    try {
      prepareHandoff(person, db, {});
    } finally {
      Bun.spawnSync = original;
    }
    expect(new Set(spawned)).toEqual(new Set(["git"]));
  });
});

describe("init", () => {
  test("gitignores packets, writes the agent section once, and leaves an @AGENTS.md import alone", () => {
    const repo = tempRepo();
    writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
    const ctx = ctxFor(repo);
    init(ctx);
    init(ctx);
    const gi = readFileSync(join(repo, ".gitignore"), "utf8");
    for (const p of IGNORED) expect(gi.split("\n").filter((l) => l === p)).toHaveLength(1);
    const agents = readFileSync(join(repo, "AGENTS.md"), "utf8");
    expect(agents.split("<!-- baton:start -->")).toHaveLength(2);
    expect(readFileSync(join(repo, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    expect(sh(repo, ["git", "check-ignore", ".baton/handoffs/h-1.md"])).toBe(
      ".baton/handoffs/h-1.md",
    );
  });

  test("upsertSection replaces an old section in place", () => {
    const old = "# Repo\n\n<!-- baton:start -->\nold\n<!-- baton:end -->\n\nmore\n";
    const out = upsertSection(old, AGENT_SECTION);
    expect(out.startsWith("# Repo\n\n<!-- baton:start -->")).toBe(true);
    expect(out.endsWith("<!-- baton:end -->\n\nmore\n")).toBe(true);
    expect(out).not.toContain("\nold\n");
  });
});

describe("cli", () => {
  test("unknown and removed commands are usage errors (exit 2)", async () => {
    const ctx = ctxFor(tempRepo());
    expect((await run(["nope"], ctx, memLedger())).code).toBe(2);
    expect((await run(["import", "claude", "x.json"], ctx, memLedger())).code).toBe(2);
    for (const cmd of ["digest", "hook", "record-commit"])
      expect((await run([cmd], ctx, memLedger())).code).toBe(2);
    expect((await run(["handoff", "read", "bad-id"], ctx, memLedger())).code).toBe(2);
  });

  test("--json returns data, and repeatable fields work", async () => {
    const repo = tempRepo();
    const ctx = ctxFor(repo, CODEX_ENV);
    const out = await run(
      [
        "handoff",
        "create",
        "--json",
        "--goal",
        "g",
        "--acceptance",
        "a",
        "--acceptance",
        "b",
        "--next",
        "n",
        "--observation",
        "none ran",
      ],
      ctx,
      memLedger(),
    );
    expect(out.json).toBe(true);
    expect(out.data).toMatchObject({ ok: true, id: "h-1" });
  });

  test("baton test passes everything after -- to the command", async () => {
    const ctx = ctxFor(tempRepo(), {});
    const db = memLedger();
    const original = process.stdout.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      const out = await run(["test", "--", "sh", "-c", "exit 3"], { ...ctx, env: cleanEnv() }, db);
      expect(out.code).toBe(1);
    } finally {
      process.stdout.write = original;
    }
    expect(db.query("SELECT exit_code FROM test_results").get()).toEqual({ exit_code: 3 });
  });
});
