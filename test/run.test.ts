import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { type RunArgs, runAgent } from "../src/commands/run.ts";
import { UsageError } from "../src/lib/context.ts";
import { CLAUDE_ENV, CODEX_ENV, ctxFor, fixture, memLedger, tempDir, tempRepo } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Setup = ReturnType<typeof setup>;

function setup(interactive = true, agentEnv: Record<string, string> = {}, mode = "normal") {
  const repo = tempRepo();
  const scratch = tempDir("baton-run-");
  dirs.push(repo, scratch);
  const logPath = join(scratch, "inbound.jsonl");
  const pidPath = join(scratch, "pid");
  const ctx = ctxFor(
    repo,
    {
      ...agentEnv,
      BATON_CODEX_CMD: `${process.execPath} ${fixture("fake-codex-app-server.ts")} ${mode}`,
      FAKE_LOG: logPath,
      FAKE_PID_FILE: pidPath,
    },
    ":memory:",
    interactive,
  );
  const inbound = () =>
    existsSync(logPath)
      ? readFileSync(logPath, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { id?: number; method?: string; result?: unknown })
      : [];
  return { repo, ctx, db: memLedger(), pidPath, inbound };
}

function keysOf(...pressed: string[]) {
  const queue = [...pressed];
  return async () => queue.shift();
}

async function runWith(
  s: Setup,
  pressed: string[],
  args: Partial<RunArgs> = { words: ["do", "it"] },
) {
  const lines: string[] = [];
  const outcome = await runAgent(
    s.ctx,
    s.db,
    { words: [], json: false, ...args },
    { out: (l) => lines.push(l), keys: keysOf(...pressed) },
  );
  return { outcome, lines };
}

const answerTo = (s: Setup) => s.inbound().find((m) => m.id === 900)?.result;

describe("baton run", () => {
  test("an agent session or a session with no terminal cannot start a run", async () => {
    for (const s of [setup(true, CLAUDE_ENV), setup(true, CODEX_ENV), setup(false)]) {
      const out = await run(["run", "do", "it"], s.ctx, s.db);
      expect(out.code).toBe(1);
      expect(out.text).toContain("only on the person's action");
      expect(existsSync(s.pidPath)).toBe(false);
    }
  });

  test("a run prints the session, the command, the message and the completion in order", async () => {
    const s = setup();
    const { outcome, lines } = await runWith(s, ["a"]);
    expect(outcome.code).toBe(0);
    expect(lines).toEqual([
      "● codex thread-1 fake-model",
      "  working",
      "  $ ls -la",
      "▲ GATE command: ls -la",
      "  [a] approve  [s] approve for session  [d] deny  [c] cancel turn",
      "  → approved",
      "  ✓ exit 0",
      "  ~ a.txt",
      "■ completed, 15 tokens",
      "  resume: baton run --resume thread-1 <prompt>",
    ]);
  });

  test("the key a approves a gate with the vendor's own value and the turn completes", async () => {
    const s = setup();
    const { outcome } = await runWith(s, ["a"]);
    expect(outcome.code).toBe(0);
    expect(answerTo(s)).toEqual({ decision: "accept" });
  });

  test("the key d denies a gate with the vendor's own value", async () => {
    const s = setup();
    await runWith(s, ["d"]);
    expect(answerTo(s)).toEqual({ decision: "decline" });
  });

  test("after a key, the run says which answer was sent", async () => {
    const { lines } = await runWith(setup(), ["d"]);
    expect(lines).toContain("  → denied");
  });

  test("an unknown key does not answer the gate", async () => {
    const s = setup();
    const { lines } = await runWith(s, ["x", "a"]);
    expect(lines.filter((l) => l.startsWith("  [a]"))).toHaveLength(2);
    expect(s.inbound().filter((m) => m.id === 900)).toHaveLength(1);
    expect(answerTo(s)).toEqual({ decision: "accept" });
  });

  test("a gate with no key left is never answered and the run ends with code 1", async () => {
    const s = setup();
    const { outcome } = await runWith(s, []);
    expect(outcome.code).toBe(1);
    expect(outcome.text).toContain("left at a gate");
    expect(answerTo(s)).toBeUndefined();
  });

  test("with --json a gate cannot be answered", async () => {
    const s = setup();
    const lines: string[] = [];
    const outcome = await runAgent(
      s.ctx,
      s.db,
      { words: ["go"], json: true },
      { out: (l) => lines.push(l), keys: keysOf("a") },
    );
    expect(outcome.code).toBe(1);
    expect(lines).toEqual([]);
    expect(answerTo(s)).toBeUndefined();
  });

  test("the run is recorded in the ledger with vendor codex and its session id, and no prompt text", async () => {
    const s = setup();
    await runWith(s, ["a"], { words: ["secret-prompt-words"] });
    const rows = s.db.query("SELECT * FROM runs").all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ vendor: "codex", session_id: "thread-1", model: "fake-model" });
    expect(JSON.stringify(rows)).not.toContain("secret-prompt-words");
  });

  test("--handoff refuses a packet Baton did not write", async () => {
    const s = setup();
    const dir = join(s.repo, ".baton", "handoffs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "h-1.md"), "---\ngoal: x\n---\n");
    const { outcome } = await runWith(s, ["a"], { words: [], handoff: "h-1" });
    expect(outcome.code).toBe(1);
    expect(outcome.text).toContain("refused");
    expect(existsSync(s.pidPath)).toBe(false);
  });

  test("neither a prompt nor --handoff is a usage error", async () => {
    const s = setup();
    await expect(runWith(s, [], { words: [] })).rejects.toBeInstanceOf(UsageError);
  });

  test("a gate withdrawn while waiting is not answered", async () => {
    const s = setup(true, {}, "resolved-end");
    const hang = () => new Promise<string | undefined>(() => undefined);
    const lines: string[] = [];
    await runAgent(
      s.ctx,
      s.db,
      { words: ["go"], json: false },
      { out: (l) => lines.push(l), keys: hang },
    );
    expect(lines.some((l) => l.startsWith("  gate withdrawn: "))).toBe(true);
    expect(answerTo(s)).toBeUndefined();
  });

  test("a gate of kind other cancels the turn without an answer", async () => {
    const s = setup(true, {}, "other");
    const { outcome, lines } = await runWith(s, ["a"]);
    expect(outcome.code).toBe(1);
    expect(lines).toContain("  this request type is not supported yet; the turn is cancelled");
    expect(answerTo(s)).toBeUndefined();
    expect(s.inbound().some((m) => m.method === "turn/interrupt")).toBe(true);
  });

  test("the child process is gone after the run", async () => {
    const s = setup();
    await runWith(s, ["a"]);
    const pid = Number(readFileSync(s.pidPath, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
