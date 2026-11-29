import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handoffCreate, handoffRead } from "../src/commands/handoff.ts";
import { runTest } from "../src/commands/test.ts";
import { runTui } from "../src/commands/tui.ts";
import { ClaudeSession } from "../src/drivers/claude.ts";
import type { AgentEvent, AgentEventListener, AgentSession } from "../src/drivers/types.ts";
import type { Driver, SessionStart } from "../src/run/open.ts";
import { SGR_CODES } from "../src/tui/render.ts";
import type { TuiIo } from "../src/tui/screen.ts";
import { MAX_GATES } from "../src/turns/compile.ts";
import { recordVerb } from "../src/verbs/store.ts";
import { assistant, FakeClaude, initMessage, resultMessage, toolResult } from "./fake-claude.ts";
import { CLAUDE_ENV, CODEX_ENV, ctxFor, memLedger, sh, tempRepo } from "./helpers.ts";

const strip = (line: string) =>
  SGR_CODES.reduce((text, code) => text.replaceAll(`\x1b[${code}m`, ""), line);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A scripted terminal: keys come from press(), and until() fails the test instead of hanging. */
function rig() {
  const repo = tempRepo();
  dirs.push(repo);
  const db = memLedger();
  const frames: string[] = [];
  const queue: string[] = [];
  let last = "";
  let ended = false;
  let wake: (() => void) | undefined;
  const io: TuiIo = {
    size: () => ({ cols: 100, rows: 24 }),
    draw(lines) {
      last = lines.map(strip).join("\n");
      frames.push(last);
    },
    async *keys() {
      for (;;) {
        for (let key = queue.shift(); key !== undefined; key = queue.shift()) yield key;
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
    onResize: () => () => undefined,
    close() {},
  };
  const press = (...keys: string[]) => {
    queue.push(...keys);
    wake?.();
  };
  return {
    repo,
    db,
    io,
    frames,
    frame: () => last,
    press,
    type: (text: string) => press(...text),
    end() {
      ended = true;
      wake?.();
    },
    async until(check: () => boolean, what: string) {
      const deadline = Date.now() + 3500;
      while (!check()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${last}`);
        await Bun.sleep(5);
      }
    },
  };
}
type Rig = ReturnType<typeof rig>;

function claudeOpener(fake: FakeClaude) {
  const opened: Driver[] = [];
  const open = (driver: Driver, start: { cwd: string; env: Record<string, string> }) => {
    opened.push(driver);
    return new ClaudeSession({
      ...start,
      executable: "claude",
      query: fake.query,
      closeTimeoutMs: 200,
    });
  };
  return { open, opened };
}

class StubSession implements AgentSession {
  readonly vendor = "claude";
  interrupts = 0;
  closes = 0;
  readonly answers: string[] = [];
  private readonly listeners: AgentEventListener[] = [];
  constructor(
    private readonly script: (s: StubSession, prompt: string) => void = () => undefined,
  ) {}
  async start() {}
  async send(prompt: string) {
    this.script(this, prompt);
  }
  onEvent(listener: AgentEventListener) {
    this.listeners.push(listener);
    return () => undefined;
  }
  emit(event: AgentEvent) {
    for (const l of this.listeners) l(event);
  }
  async answerApproval(_id: string, decision: unknown) {
    this.answers.push(String(decision));
  }
  async interrupt() {
    this.interrupts++;
  }
  async close() {
    this.closes++;
  }
}

const launch = (r: Rig, open: Parameters<typeof runTui>[3], env: Record<string, string> = {}) =>
  runTui(ctxFor(r.repo, env), r.db, r.io, open);

/** n, the text, then Enter, on the claude driver. */
function begin(r: Rig, text: string) {
  r.press("n", "tab");
  r.type(text);
  r.press("enter");
}

/** A new gate card does not take the selection, so a key meant for another card cannot answer it. */
async function atGate(r: Rig) {
  await r.until(() => r.frame().includes("▲"), "a gate card");
  r.press("k");
  await r.until(() => r.frame().includes("[a] approve"), "the gate selected");
}
const turnRows = (r: Rig) =>
  r.db.query("SELECT status, paths FROM cards WHERE kind = 'turn'").all() as {
    status: string;
    paths: string;
  }[];

function writeTurn(seen: { ran?: boolean }, tool: { defaultToNo?: boolean } = {}) {
  return async (f: FakeClaude) => {
    f.emit(initMessage());
    f.emit(
      assistant([
        { type: "tool_use", id: "t1", name: "Write", input: { file_path: "x.txt", content: "x" } },
      ]),
    );
    const { ran, result } = await f.tool("Write", { file_path: "x.txt", content: "x" }, "t1", tool);
    seen.ran = ran;
    f.emit(toolResult("t1", ran ? "ok" : "denied", !ran));
    if (result?.behavior === "deny" && result.interrupt) {
      f.emit(resultMessage("error_during_execution", true));
      return;
    }
    f.emit(assistant([{ type: "text", text: "done" }]));
    f.emit(resultMessage());
  };
}

describe("baton tui grown panel", () => {
  const countOf = (r: Rig, kind: string) =>
    (
      r.db.query("SELECT count FROM verbs WHERE kind = $kind").get({ kind }) as {
        count: number;
      } | null
    )?.count;

  test("a resume shortcut, typing and Enter open a session with that id and count the resume", async () => {
    const r = rig();
    recordVerb(r.db, realpathSync(r.repo), "resume", "claude sess-abcdef123", new Date());
    const starts: { driver: Driver; resume?: string }[] = [];
    const open = (driver: Driver, start: SessionStart) => {
      starts.push({ driver, resume: start.resume });
      return new StubSession((s) =>
        s.emit({ type: "session-started", vendor: "claude", sessionId: "sess-abcdef123" }),
      );
    };
    const done = launch(r, open);
    await r.until(() => r.frame().includes("resume claude sess-abc"), "the panel");
    r.press("1");
    await r.until(() => r.frame().includes("resume sess-abc"), "the resume prompt");
    expect(starts).toEqual([]);
    r.press("tab");
    r.type("go");
    r.press("enter");
    await r.until(() => countOf(r, "resume") === 2, "the resume verb");
    expect(starts).toEqual([{ driver: "claude", resume: "sess-abcdef123" }]);
    await r.until(() => r.frame().includes("claude: resume sess-abc"), "the live card title");
    r.press("q");
    await done;
  });

  test("a test shortcut runs after two presses with no stdin, records a result and counts up", async () => {
    const r = rig();
    const ctx = ctxFor(r.repo);
    await runTest(ctx, r.db, ["sh", "-c", "read x; echo got"], true, "ignore");
    const rows = () => (r.db.query("SELECT id FROM test_results").all() as unknown[]).length;
    const done = launch(r, () => "no agent here");
    await r.until(() => r.frame().includes("test: sh -c read x"), "the panel");
    r.press("1");
    await r.until(() => r.frame().includes('run "test: sh'), "the arm notice");
    expect(rows()).toBe(1);
    r.press("1");
    await r.until(() => rows() === 2, "the second result");
    await r.until(() => r.frame().includes("×2"), "the count");
    r.press("q");
    await done;
  });

  test("quit waits for the shortcut test to record its result", async () => {
    const r = rig();
    const release = join(r.repo, "release");
    const argv = ["sh", "-c", 'while [ ! -f "$1" ]; do sleep 0.05; done', "sh", release];
    recordVerb(r.db, realpathSync(r.repo), "test", JSON.stringify(argv), new Date());
    const done = launch(r, () => "no agent here");
    try {
      r.press("1", "1", "q");
      await r.until(() => r.frame().includes("press Ctrl-C to stop it"), "the blocked quit");
      expect(r.db.query("SELECT id FROM test_results").all()).toEqual([]);
      writeFileSync(release, "");
      await r.until(() => r.frame().includes("test 1 passed"), "the recorded result");
      r.press("q");
      expect((await done).code).toBe(0);
    } finally {
      r.end();
      await done;
    }
  });

  test.each(["SIGTERM", "ctrl-c"] as const)(
    "%s stops the shortcut's child process without recording a result",
    async (key) => {
      const r = rig();
      const ready = join(r.repo, "ready");
      const release = join(r.repo, "release");
      const marker = join(r.repo, "finished");
      const argv = [
        "sh",
        "-c",
        'sh -c \'touch "$1"; while [ ! -f "$2" ]; do sleep 0.05; done; touch "$3"\' sh "$@" & wait',
        "sh",
        ready,
        release,
        marker,
      ];
      recordVerb(r.db, realpathSync(r.repo), "test", JSON.stringify(argv), new Date());
      const exits: number[] = [];
      const done = runTui(
        ctxFor(r.repo),
        r.db,
        r.io,
        () => "no agent",
        (code) => exits.push(code),
      );
      try {
        r.press("1", "1");
        await r.until(() => existsSync(ready), "the child process start");
        if (key === "SIGTERM") {
          process.emit("SIGTERM");
          await r.until(() => exits.length === 1, "the exit");
          expect(exits).toEqual([143]);
        } else {
          r.press(key);
          expect((await done).code).toBe(0);
        }
        writeFileSync(release, "");
        await Bun.sleep(150);
        expect(existsSync(marker)).toBe(false);
        expect(r.db.query("SELECT id FROM test_results").all()).toEqual([]);
      } finally {
        if (!existsSync(release)) writeFileSync(release, "");
        r.end();
        await done;
      }
    },
  );
});

describe("baton tui starts sessions", () => {
  test("nothing opens before Enter in prompt mode, and one session opens after it", async () => {
    const r = rig();
    const { open, opened } = claudeOpener(new FakeClaude());
    const done = launch(r, open);
    r.press("n");
    r.type("fix the bug");
    await r.until(() => r.frame().includes("› fix the bug"), "the typed prompt");
    expect(opened).toEqual([]);
    r.press("tab", "enter");
    await atGate(r);
    expect(opened).toEqual(["claude"]);
    r.press("q");
    await done;
    expect(opened).toHaveLength(1);
  });

  test("a gate is never answered without a key", async () => {
    const r = rig();
    const fake = new FakeClaude();
    const { open } = claudeOpener(fake);
    const done = launch(r, open);
    begin(r, "go");
    await atGate(r);
    await Bun.sleep(50);
    r.press("q");
    await done;
    expect(fake.results.some((x) => x.behavior === "allow")).toBe(false);
    expect(fake.interrupts).toBeGreaterThan(0);
    expect(fake.closed).toBe(true);
    expect(r.frames.some((f) => f.includes("→ approved"))).toBe(false);
  });

  test("a on the gate card approves it, finishes the turn and persists the turn card", async () => {
    const r = rig();
    const fake = new FakeClaude();
    const seen: { ran?: boolean } = {};
    fake.turn = writeTurn(seen);
    const { open } = claudeOpener(fake);
    const done = launch(r, open);
    begin(r, "write x");
    await atGate(r);
    r.press("a");
    await r.until(() => turnRows(r).length > 0, "the persisted turn card");
    expect(seen.ran).toBe(true);
    expect(turnRows(r)[0]).toMatchObject({ status: "completed" });
    expect(turnRows(r)[0]?.paths).toContain("x.txt");
    await r.until(() => !r.frame().includes("▲"), "the gate card to go");
    r.press("q");
    await done;
  });

  test("d denies the tool call and c cancels the turn", async () => {
    for (const [key, status, behavior] of [
      ["d", "completed", "deny"],
      ["c", "interrupted", "deny"],
    ] as const) {
      const r = rig();
      const fake = new FakeClaude();
      const seen: { ran?: boolean } = {};
      fake.turn = writeTurn(seen);
      const { open } = claudeOpener(fake);
      const done = launch(r, open);
      begin(r, "write x");
      await atGate(r);
      r.press(key);
      await r.until(() => turnRows(r).length > 0, "the persisted turn card");
      expect(seen.ran).toBe(false);
      expect(fake.results[0]?.behavior).toBe(behavior);
      expect(turnRows(r)[0]?.status).toBe(status);
      r.press("q");
      await done;
    }
  });

  test("a gate that needs a second key stays unanswered after one a, and after a then d", async () => {
    const r = rig();
    const fake = new FakeClaude();
    const seen: { ran?: boolean } = {};
    fake.turn = writeTurn(seen, { defaultToNo: true });
    const { open } = claudeOpener(fake);
    const done = launch(r, open);
    begin(r, "write x");
    await atGate(r);
    r.press("a");
    await r.until(() => r.frame().includes("needs a second key"), "the second-key notice");
    expect(fake.results).toEqual([]);
    r.press("d");
    await r.until(() => r.frame().includes("not approved"), "the disarm notice");
    expect(fake.results).toEqual([]);
    r.press("a", "a");
    await r.until(() => turnRows(r).length > 0, "the persisted turn card");
    expect(fake.results.map((x) => x.behavior)).toEqual(["allow"]);
    r.press("q");
    await done;
  });

  test("a with a non-gate card selected answers nothing", async () => {
    const r = rig();
    const fake = new FakeClaude();
    fake.turn = async (f) => {
      f.emit(initMessage());
      await new Promise<void>(() => undefined);
    };
    const { open } = claudeOpener(fake);
    const done = launch(r, open);
    begin(r, "wait");
    await r.until(() => r.frame().includes("●"), "the live card");
    r.press("a");
    await r.until(() => r.frame().includes("select a gate to answer it"), "the notice");
    expect(fake.results).toEqual([]);
    r.press("q");
    await done;
  });

  test("in prompt mode a, d, c and q are typed into the prompt and answer nothing", async () => {
    const r = rig();
    const fake = new FakeClaude();
    const { open, opened } = claudeOpener(fake);
    const done = launch(r, open);
    begin(r, "go");
    await atGate(r);
    r.press("n");
    r.type("adcq");
    await r.until(() => r.frame().includes("› adcq"), "the typed keys");
    expect(fake.results).toEqual([]);
    expect(fake.interrupts).toBe(0);
    expect(opened).toHaveLength(1);
    r.press("escape", "q");
    await done;
  });

  test("an unsupported gate interrupts the turn and opens no gate card", async () => {
    const r = rig();
    const stub = new StubSession((s) => {
      s.emit({ type: "session-started", vendor: "claude", sessionId: "x1", model: "m" });
      s.emit({ type: "turn-started", turnId: "t1" });
      s.emit({
        type: "approval-requested",
        id: "g1",
        kind: "other",
        summary: "odd",
        options: [],
        raw: null,
      });
    });
    const done = launch(r, () => stub);
    begin(r, "go");
    await r.until(() => stub.interrupts === 1, "the interrupt");
    await r.until(() => r.frame().includes("not supported yet"), "the notice");
    expect(
      r
        .frame()
        .split("\n")
        .some((l) => l.split("│")[1]?.includes("▲")),
    ).toBe(false);
    r.press("q");
    await done;
    expect(stub.answers).toEqual([]);
  });

  test("a fifth session is refused while four are live", async () => {
    const r = rig();
    const opened: StubSession[] = [];
    const done = launch(r, () => {
      const s = new StubSession();
      opened.push(s);
      return s;
    });
    for (let i = 0; i < 5; i++) begin(r, `job ${i}`);
    await r.until(() => r.frame().includes("sessions are live"), "the refusal");
    expect(opened).toHaveLength(4);
    r.press("q");
    await done;
    expect(opened.every((s) => s.closes > 0)).toBe(true);
  });

  test("Enter on a handoff Baton did not trust opens no session and shows the refusal", async () => {
    const r = rig();
    const agent = ctxFor(r.repo, CLAUDE_ENV);
    await runTest(agent, r.db, ["sh", "-c", "echo ' 1 fail'; exit 1"], true);
    const made = handoffCreate(agent, r.db, {
      goal: "ship it",
      acceptance: ["a"],
      next: "n",
      observation: ["1 fail"],
    });
    expect(made.code).toBe(0);
    let opens = 0;
    const done = launch(r, () => {
      opens++;
      return "no";
    });
    await r.until(() => r.frame().includes("handoff h-1"), "the handoff card");
    sh(r.repo, ["git", "add", "-f", ".baton/handoffs/h-1.md"]);
    r.press("j", "enter", "enter");
    await r.until(() => r.frame().includes("refused"), "the refusal");
    expect(opens).toBe(0);
    r.press("q");
    await done;
  });

  test("continuing a handoff asks for a receipt and clears the card after the turn", async () => {
    const r = rig();
    const made = handoffCreate(ctxFor(r.repo, CLAUDE_ENV), r.db, {
      goal: "ship it",
      acceptance: ["a"],
      next: "n",
      observation: ["a passes"],
    });
    expect(made.code).toBe(0);
    let prompt = "";
    let receipt: number | undefined;
    const done = launch(
      r,
      () =>
        new StubSession((s, sent) => {
          prompt = sent;
          s.emit({
            type: "session-started",
            vendor: "codex",
            sessionId: CODEX_ENV.CODEX_THREAD_ID,
          });
          s.emit({ type: "turn-started", turnId: "t1" });
          receipt = handoffRead(ctxFor(r.repo, CODEX_ENV), r.db, "h-1").code;
          s.emit({ type: "turn-completed", turnId: "t1", status: "completed" });
        }),
    );
    try {
      await r.until(() => r.frame().includes("handoff h-1"), "the waiting handoff");
      r.press("enter", "enter");
      await r.until(() => turnRows(r).length === 1, "the completed turn");
      expect(prompt).toContain("baton handoff read h-1");
      expect(receipt).toBe(0);
      expect(r.db.query("SELECT state FROM cards WHERE kind = 'handoff'").get()).toEqual({
        state: "done",
      });
      expect(
        r.db.query("SELECT r.session_id FROM handoffs h JOIN runs r ON r.id = h.to_run").get(),
      ).toEqual({ session_id: CODEX_ENV.CODEX_THREAD_ID });
    } finally {
      r.end();
      await done;
    }
  });

  test("the ledger records the run and the verb, and no table holds the prompt", async () => {
    const r = rig();
    const fake = new FakeClaude();
    const { open } = claudeOpener(fake);
    const done = launch(r, open);
    begin(r, "SECRET-PROMPT-XYZ");
    await atGate(r);
    r.press("a");
    await r.until(() => turnRows(r).length > 0, "the persisted turn card");
    r.press("q");
    await done;
    expect(r.db.query("SELECT vendor FROM runs").all()).toEqual([{ vendor: "claude-code" }]);
    expect(r.db.query("SELECT kind, arg FROM verbs").all()).toEqual([
      { kind: "run", arg: "claude" },
    ]);
    const tables = r.db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    for (const { name } of tables) {
      const rows = JSON.stringify(r.db.query(`SELECT * FROM ${name}`).all());
      expect(rows).not.toContain("SECRET-PROMPT-XYZ");
    }
  });

  test("runTui refuses inside an agent session and opens nothing", async () => {
    const r = rig();
    let opens = 0;
    r.press("n", "x", "enter");
    const out = await runTui(ctxFor(r.repo, CLAUDE_ENV), r.db, r.io, () => {
      opens++;
      return "no";
    });
    expect(out.code).toBe(1);
    expect(opens).toBe(0);
  });
});

describe("baton tui: review fixes", () => {
  class IdStub extends StubSession {
    readonly answered: string[] = [];
    override async answerApproval(id: string, decision: unknown) {
      this.answered.push(`${id}:${String(decision)}`);
    }
  }
  const gateEvent = (id: string, summary: string): AgentEvent => ({
    type: "approval-requested",
    id,
    kind: "command",
    summary,
    options: ["accept", "decline", "cancel"],
    raw: null,
  });
  const opening = (stub: StubSession) => () => stub;
  const live = (s: StubSession) => {
    s.emit({ type: "session-started", vendor: "claude", sessionId: "sess-1", model: "m" });
    s.emit({ type: "turn-started", turnId: "t1" });
  };
  const rightPane = (frame: string) =>
    frame
      .split("\n")
      .map((line) => line.slice(34))
      .join("\n");

  test("x on a running turn card says so and keeps the TUI and the session", async () => {
    const r = rig();
    const stub = new StubSession(live);
    const done = launch(r, opening(stub));
    begin(r, "hi");
    await r.until(() => r.frame().includes("●"), "the live card");
    r.press("x");
    await r.until(() => r.frame().includes("a running turn closes when it ends"), "the notice");
    expect(stub.closes).toBe(0);
    r.end();
    expect((await done).code).toBe(0);
    expect(stub.closes).toBe(1);
  });

  test("two gates in one session: each card shows and answers only its own gate", async () => {
    const r = rig();
    const stub = new IdStub((s) => {
      live(s);
      s.emit(gateEvent("g1", "rm one"));
      s.emit(gateEvent("g2", "rm two"));
    });
    const done = launch(r, opening(stub));
    begin(r, "hi");
    await r.until(() => (r.frame().match(/▲/g) ?? []).length >= 2, "two gate cards");
    r.press("k", "k", "k");
    await r.until(() => rightPane(r.frame()).includes("rm one"), "the first gate selected");
    expect(rightPane(r.frame())).not.toContain("rm two");
    r.press("a");
    await r.until(() => stub.answered.length === 1, "the first answer");
    expect(stub.answered).toEqual(["g1:accept"]);
    await r.until(() => rightPane(r.frame()).includes("rm two"), "the second gate shown");
    r.press("a");
    await r.until(() => r.frame().includes("press enter first"), "the moved notice");
    expect(stub.answered).toEqual(["g1:accept"]);
    r.press("enter", "a");
    await r.until(() => stub.answered.length === 2, "the second answer");
    expect(stub.answered).toEqual(["g1:accept", "g2:accept"]);
    r.end();
    await done;
  });

  test("a gate past the cap cancels the turn and opens no card it could not answer", async () => {
    const r = rig();
    const stub = new StubSession((s) => {
      live(s);
      for (let i = 0; i <= MAX_GATES; i++) s.emit(gateEvent(`g${i}`, `cmd ${i}`));
    });
    const done = launch(r, opening(stub));
    begin(r, "hi");
    await r.until(() => stub.interrupts === 1, "the cancel");
    await r.until(() => r.frame().includes(`more than ${MAX_GATES} open gates`), "the notice");
    // MAX_GATES gate cards plus the live card: no card for the gate past the cap.
    expect(r.frame()).toContain(`▲ ${MAX_GATES} needs you`);
    expect(r.frame()).toContain("● 1 working");
    r.end();
    await done;
  });

  test("SIGTERM interrupts and closes every session before Baton exits", async () => {
    const r = rig();
    const stub = new StubSession(live);
    const exits: number[] = [];
    let opened = 0;
    const open = () => {
      opened++;
      return stub;
    };
    const done = runTui(ctxFor(r.repo), r.db, r.io, open, (code) => exits.push(code));
    begin(r, "hi");
    await r.until(() => r.frame().includes("●"), "the live card");
    process.emit("SIGTERM");
    begin(r, "started during shutdown");
    await r.until(() => exits.length === 1, "the exit");
    await Bun.sleep(30);
    expect(exits).toEqual([143]);
    expect(opened).toBe(1);
    expect(stub.interrupts).toBe(1);
    expect(stub.closes).toBe(1);
    r.end();
    await done;
    expect(process.listenerCount("SIGTERM")).toBe(0);
  });
});
