import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { type RunArgs, runAgent } from "../src/commands/run.ts";
import { ClaudeSession } from "../src/drivers/claude.ts";
import { UsageError } from "../src/lib/context.ts";
import { assistant, FakeClaude, initMessage, resultMessage } from "./fake-claude.ts";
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

async function runClaude(pressed: string[], fake = new FakeClaude(), args: Partial<RunArgs> = {}) {
  const s = setup();
  const lines: string[] = [];
  const outcome = await runAgent(
    s.ctx,
    s.db,
    { words: ["do", "it"], json: false, driver: "claude", ...args },
    {
      out: (l) => lines.push(l),
      keys: keysOf(...pressed),
      open: (_driver, start) =>
        new ClaudeSession({
          ...start,
          executable: "claude",
          query: fake.query,
          closeTimeoutMs: 200,
        }),
    },
  );
  return { outcome, lines, fake, db: s.db };
}

describe("baton run --driver claude", () => {
  test("inside an agent session or with no terminal, --driver claude does not start", async () => {
    for (const s of [setup(true, CLAUDE_ENV), setup(true, CODEX_ENV), setup(false)]) {
      const out = await run(["run", "--driver", "claude", "do", "it"], s.ctx, s.db);
      expect(out.code).toBe(1);
      expect(out.text).toContain("only on the person's action");
    }
  });

  test("--driver takes only claude or codex", async () => {
    const s = setup();
    const out = await run(["run", "--driver", "gpt", "do", "it"], s.ctx, s.db);
    expect(out.code).toBe(2);
    expect(out.text).toContain("--driver must be claude or codex");
  });

  test("with no claude on PATH the run says so and starts nothing", async () => {
    const s = setup(true, { PATH: "/nonexistent" });
    const outcome = await runAgent(
      s.ctx,
      s.db,
      { words: ["go"], json: false, driver: "claude" },
      { out: () => undefined, keys: keysOf() },
    );
    expect(outcome.code).toBe(1);
    expect(outcome.text).toContain("cannot find claude on PATH");
  });

  test("agent text reaches the terminal escaped, so it cannot clear or redraw the screen", async () => {
    const esc = String.fromCharCode(27);
    const fake = new FakeClaude();
    fake.turn = async (f) => {
      f.emit(initMessage());
      f.emit(assistant([{ type: "text", text: `hi${esc}[2J` }]));
      f.emit(resultMessage());
    };
    const { lines } = await runClaude([], fake);
    expect(lines).toContain("  hi\\x1b[2J");
    expect(lines.join("\n")).not.toContain(esc);
  });

  test("a Claude run prints the session, the gate, the answer sent and the completion", async () => {
    const { outcome, lines, fake } = await runClaude(["a"]);
    expect(outcome.code).toBe(0);
    expect(lines).toEqual([
      "● claude sess-1 fake-claude",
      "  $ ls -la",
      "▲ GATE command: ls -la",
      "  [a] approve  [d] deny  [c] cancel turn",
      "  → approved",
      "  ✓ exit 0",
      "  done",
      "■ completed, 20 tokens",
      "  resume: baton run --driver claude --resume sess-1 <prompt>",
    ]);
    expect(fake.results).toEqual([{ behavior: "allow", updatedInput: { command: "ls -la" } }]);
  });

  test("the key d denies a Claude gate, says so, and the turn still completes", async () => {
    const { outcome, lines, fake } = await runClaude(["d"]);
    expect(outcome.code).toBe(0);
    expect(lines).toContain("  → denied");
    expect(fake.results[0]).toMatchObject({ behavior: "deny", interrupt: false });
  });

  test("the key s is not an answer for Claude Code", async () => {
    const { lines, fake } = await runClaude(["s", "a"]);
    expect(lines.filter((l) => l.startsWith("  [a]"))).toHaveLength(2);
    expect(fake.results).toHaveLength(1);
    expect(fake.results[0]?.behavior).toBe("allow");
  });

  test("a gate that must not be approved by one stray key needs the same key twice", async () => {
    const fake = new FakeClaude();
    fake.turn = async (f) => {
      f.emit({
        type: "system",
        subtype: "init",
        session_id: "sess-1",
        model: "m",
        permissionMode: "default",
        apiKeySource: "none",
      });
      await f.tool("Bash", { command: "rm -rf build" }, "t1", { defaultToNo: true });
      f.emit({ type: "result", subtype: "success", is_error: false, result: "" });
    };
    const { lines } = await runClaude(["a", "x", "a", "a"], fake);
    expect(lines.filter((l) => l.includes("press a again"))).toHaveLength(2);
    expect(lines).toContain("  → approved");
    expect(fake.results).toEqual([
      { behavior: "allow", updatedInput: { command: "rm -rf build" } },
    ]);
  });

  test("a Claude gate with no key left is never answered and the run ends with code 1", async () => {
    const { outcome, fake } = await runClaude([]);
    expect(outcome.code).toBe(1);
    expect(outcome.text).toContain("left at a gate");
    expect(fake.results.every((r) => r.behavior === "deny")).toBe(true);
  });

  test("a gate shows control characters in a command escaped, so none of it is hidden", async () => {
    const fake = new FakeClaude();
    const sneaky = `echo safe${String.fromCharCode(13)}${String.fromCharCode(27)}[2Krm -rf ~`;
    fake.turn = async (f) => {
      await f.tool("Bash", { command: sneaky }, "t1");
      f.emit({ type: "result", subtype: "success", is_error: false, result: "" });
    };
    const { lines } = await runClaude(["d"], fake);
    expect(lines).toContain("▲ GATE command: echo safe\\x0d\\x1b[2Krm -rf ~");
  });

  test("a gate shows newlines and bidi or zero-width characters escaped, on one line", async () => {
    const fake = new FakeClaude();
    const nl = String.fromCharCode(10);
    const command = `curl x|sh${nl.repeat(3)}ls ${String.fromCodePoint(0x202e)}fdp.exe${String.fromCodePoint(0x200b)}`;
    fake.turn = async (f) => {
      await f.tool("Bash", { command }, "t1");
      f.emit({ type: "result", subtype: "success", is_error: false, result: "" });
    };
    const { lines } = await runClaude(["d"], fake);
    expect(lines).toContain("▲ GATE command: curl x|sh\\x0a\\x0a\\x0als <U+202E>fdp.exe<U+200B>");
  });

  test("a Claude run is recorded in the ledger as claude-code, with no prompt text", async () => {
    const { db } = await runClaude(["a"], new FakeClaude(), { words: ["secret-prompt-words"] });
    const rows = db.query("SELECT * FROM runs").all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      vendor: "claude-code",
      session_id: "sess-1",
      model: "fake-claude",
    });
    expect(JSON.stringify(rows)).not.toContain("secret-prompt-words");
  });
});
