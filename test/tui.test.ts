import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardStore } from "../src/cards/store.ts";
import { run } from "../src/cli.ts";
import { runTest } from "../src/commands/test.ts";
import { runTui } from "../src/commands/tui.ts";
import type { AgentEvent } from "../src/drivers/types.ts";
import type { Ledger } from "../src/ledger/db.ts";
import { initialState, reduce, type UiState, withCards, withTurn } from "../src/tui/app.ts";
import { render } from "../src/tui/render.ts";
import { decodeKeys, type TuiIo } from "../src/tui/screen.ts";
import { width } from "../src/tui/text.ts";
import { CLAUDE_ENV, ctxFor, memLedger, tempRepo } from "./helpers.ts";
import { longTurn, recordClaudeTurn, recordCodexTurn } from "./turn-fixtures.ts";

type GateEvent = Extract<AgentEvent, { type: "approval-requested" }>;

const SGR = ["\x1b[7m", "\x1b[1m", "\x1b[2m", "\x1b[0m"];
const strip = (line: string) => SGR.reduce((text, code) => text.replaceAll(code, ""), line);
const EVIL = `\x1b[2J\x07\r${String.fromCodePoint(0x202e)}end`;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for exactly these
const HIDDEN = /[\x00-\x1f\x7f-\x9f\u{202e}]/u;

const GATE: GateEvent = {
  type: "approval-requested",
  id: "g1",
  kind: "command",
  summary: "ls -la",
  options: ["accept", "decline", "cancel"],
  raw: null,
};

function clock() {
  let t = Date.parse("2026-11-27T12:00:00Z");
  return () => {
    t += 1000;
    return new Date(t);
  };
}

const newStore = () => new CardStore(memLedger(), "/repo", clock());

let turnCounter = 0;
function putTurn(store: CardStore, sessionKey: string, title: string, detail?: string) {
  turnCounter++;
  return store.putTurn({
    sessionKey,
    sessionId: sessionKey,
    turnId: `t${turnCounter}`,
    runId: null,
    status: "completed",
    paths: ["a.ts", "b.ts"],
    counts: { commands: 2 },
    title,
    ...(detail === undefined ? {} : { detail }),
  });
}

function withEvents(state: UiState, sessionKey: string, events: AgentEvent[]): UiState {
  return events.reduce((s, event) => withTurn(s, sessionKey, event), state);
}

const gateOf = (events: AgentEvent[]): GateEvent => {
  const gate = events.find((e): e is GateEvent => e.type === "approval-requested");
  if (!gate) throw new Error("no gate recorded");
  return gate;
};

const upToGate = (events: AgentEvent[]) =>
  events.slice(0, events.findIndex((e) => e.type === "approval-requested") + 1);

describe("render", () => {
  test("returns exactly rows lines of exactly cols columns at every size", () => {
    const store = newStore();
    putTurn(store, "s-long", "long ".repeat(60), "detail ".repeat(100));
    putTurn(store, "s-cjk", "日本語のタイトル".repeat(20));
    putTurn(store, "s-emoji", "😀👨‍👩‍👧".repeat(30));
    store.openGate("s-gate", GATE, null);
    let state = initialState("repo", store.inbox());
    state = withEvents(state, "s-long", longTurn(5000));
    for (const [cols, rows] of [
      [40, 8],
      [80, 24],
      [200, 60],
      [30, 5],
    ] as const) {
      for (let selected = 0; selected < state.cards.length; selected++) {
        const lines = render({ ...state, selected }, { cols, rows });
        expect(lines).toHaveLength(rows);
        for (const line of lines) expect(width(strip(line))).toBe(cols);
      }
    }
  });

  test("says the terminal is too small and nothing else", () => {
    const lines = render(initialState("repo", []), { cols: 30, rows: 5 });
    expect(strip(lines[0] ?? "").trim()).toBe("terminal too small");
    expect(lines.slice(1).every((line) => line.trim() === "")).toBe(true);
  });

  test("never emits agent text raw", () => {
    const store = newStore();
    putTurn(store, "s1", `title ${EVIL}`, `detail ${EVIL}`);
    store.openGate("s2", { ...GATE, summary: `gate ${EVIL}` }, null);
    let state = initialState(`repo${EVIL}`, store.inbox());
    state = withEvents(state, "s1", [
      { type: "session-started", vendor: "claude", sessionId: "s1", model: EVIL },
      { type: "turn-started", turnId: "t" },
      { type: "command", command: `echo ${EVIL}`, finished: false },
      { type: "file-change", paths: [`p/${EVIL}`] },
      { type: "agent-message", text: `line1\n${EVIL}` },
      { type: "error", message: EVIL },
    ]);
    state = withEvents(state, "s2", [{ ...GATE, summary: `gate ${EVIL}` }]);
    const out: string[] = [];
    for (let selected = 0; selected < state.cards.length; selected++) {
      out.push(...render({ ...state, selected, notice: EVIL }, { cols: 100, rows: 30 }));
    }
    const text = strip(out.join("\n").replaceAll("\n", ""));
    expect(text).not.toMatch(HIDDEN);
    expect(text).toContain("\\x1b[2J");
    expect(text).toContain("<U+202E>");
  });

  test("shows the recorded Claude turn and the recorded Codex turn", async () => {
    const store = newStore();
    putTurn(store, "claude", "claude turn");
    putTurn(store, "codex", "codex turn");
    let state = initialState("repo", store.inbox());
    state = withEvents(state, "claude", await recordClaudeTurn());
    state = withEvents(state, "codex", await recordCodexTurn());
    const pane = (key: string) => {
      const selected = state.cards.findIndex((c) => c.sessionKey === key);
      return render({ ...state, selected }, { cols: 100, rows: 24 }).join("\n");
    };
    const claude = pane("claude");
    for (const expected of ["ls -la", "✓ exit 0", "done", "tokens 20", "fake-claude"]) {
      expect(claude).toContain(expected);
    }
    const codex = pane("codex");
    for (const expected of ["ls -la", "✓ exit 0", "~ a.txt", "working", "tokens 15"]) {
      expect(codex).toContain(expected);
    }
  });

  test("shows an open gate with its menu, and a Claude gate has no [s]", async () => {
    const store = newStore();
    const claude = upToGate(await recordClaudeTurn());
    const codex = upToGate(await recordCodexTurn());
    store.openGate("claude", gateOf(claude), null);
    store.openGate("codex", gateOf(codex), null);
    let state = initialState("repo", store.inbox());
    state = withEvents(withEvents(state, "claude", claude), "codex", codex);
    const pane = (key: string) => {
      const selected = state.cards.findIndex((c) => c.sessionKey === key);
      return render({ ...state, selected }, { cols: 100, rows: 24 }).join("\n");
    };
    expect(pane("claude")).toContain("▲ GATE command: ls -la");
    expect(pane("claude")).toContain("[a] approve");
    expect(pane("claude")).not.toContain("[s]");
    expect(pane("codex")).toContain("[s] approve for session");
  });
});

describe("reduce", () => {
  const cards = () => {
    const store = newStore();
    putTurn(store, "s1", "one");
    putTurn(store, "s2", "two");
    return store.inbox();
  };

  test("j and k clamp at both ends", () => {
    let state = initialState("repo", cards());
    state = reduce(state, "k").state;
    expect(state.selected).toBe(0);
    state = reduce(reduce(reduce(state, "j").state, "down").state, "j").state;
    expect(state.selected).toBe(1);
    expect(reduce(state, "up").state.selected).toBe(0);
  });

  test("x on a turn card gives a done effect", () => {
    const state = initialState("repo", cards());
    expect(reduce(state, "x").effects).toEqual([{ type: "done", key: state.cards[0]?.key ?? "" }]);
  });

  test("x on a gate card gives a notice and no effect", () => {
    const store = newStore();
    store.openGate("g", GATE, null);
    const out = reduce(initialState("repo", store.inbox()), "x");
    expect(out.effects).toEqual([]);
    expect(out.state.notice).toBe("a gate closes only when you answer it");
  });

  test("x with no cards says nothing is selected", () => {
    expect(reduce(initialState("repo", []), "x").state.notice).toBe("nothing selected");
  });

  test("q and ctrl-c quit, r refreshes, other keys do nothing", () => {
    const state = initialState("repo", cards());
    expect(reduce(state, "q").effects).toEqual([{ type: "quit" }]);
    expect(reduce(state, "ctrl-c").effects).toEqual([{ type: "quit" }]);
    expect(reduce(state, "r").effects).toEqual([{ type: "refresh" }]);
    expect(reduce(state, "z")).toEqual({ state, effects: [] });
  });

  test("a notice clears on the next key", () => {
    const noted = reduce(initialState("repo", []), "x").state;
    expect(noted.notice).toBeDefined();
    expect(reduce(noted, "j").state.notice).toBeUndefined();
  });
});

describe("withCards", () => {
  test("keeps the selection on the same card key after the list changes", () => {
    const store = newStore();
    putTurn(store, "s1", "one");
    putTurn(store, "s2", "two");
    let state = initialState("repo", store.inbox());
    state = reduce(state, "j").state;
    const key = state.cards[state.selected]?.key;
    putTurn(store, "s3", "three");
    state = withCards(state, store.inbox());
    expect(state.cards[state.selected]?.key).toBe(key);
  });

  test("clamps the index when the selected card is gone", () => {
    const store = newStore();
    putTurn(store, "s1", "one");
    putTurn(store, "s2", "two");
    let state = reduce(initialState("repo", store.inbox()), "j").state;
    const selected = state.cards[state.selected];
    store.done(selected?.key ?? "");
    state = withCards(state, store.inbox());
    expect(state.selected).toBe(0);
  });
});

describe("decodeKeys", () => {
  test("decodes arrows, enter, backspace, ctrl-c, ctrl-d and a lone escape", () => {
    expect(decodeKeys("\x1b[A\x1b[B\x1b[C\x1b[D")).toEqual(["up", "down", "right", "left"]);
    expect(decodeKeys("\r")).toEqual(["enter"]);
    expect(decodeKeys("\x7f")).toEqual(["backspace"]);
    expect(decodeKeys("\x03\x04")).toEqual(["ctrl-c", "ctrl-d"]);
    expect(decodeKeys("\x1b")).toEqual(["escape"]);
  });

  test("splits one chunk into several keys and drops other control bytes", () => {
    expect(decodeKeys("jj\x00k\x07x\x1b[3~é")).toEqual(["j", "j", "k", "x", "é"]);
  });
});

describe("runTui", () => {
  function fakeIo(keys: () => AsyncIterable<string>) {
    const calls = { draws: 0, closes: 0 };
    const io: TuiIo = {
      size: () => ({ cols: 80, rows: 24 }),
      draw: () => {
        calls.draws++;
      },
      keys,
      onResize: () => () => undefined,
      close: () => {
        calls.closes++;
      },
    };
    return { io, calls };
  }
  const typed = (...pressed: string[]) =>
    fakeIo(async function* () {
      yield* pressed;
    });

  async function failingTestRepo() {
    const repo = tempRepo();
    const db = memLedger();
    writeFileSync(join(repo, "fail"), "");
    const suite = ["sh", "-c", "if [ -f fail ]; then echo ' 1 fail'; exit 1; fi; echo ' 2 pass'"];
    await runTest(ctxFor(repo, CLAUDE_ENV), db, suite, true);
    return { repo, db };
  }

  const states = (db: Ledger) => db.query("SELECT state FROM cards").all();

  test("refuses inside an agent session and draws nothing", async () => {
    const { io, calls } = typed("q");
    const out = await runTui(ctxFor(tempRepo(), CLAUDE_ENV), memLedger(), io);
    expect(out.code).toBe(1);
    expect(out.data).toEqual({ ok: false, reason: "agent-session" });
    expect(calls).toEqual({ draws: 0, closes: 0 });
  });

  test("refuses with no terminal and draws nothing", async () => {
    const { io, calls } = typed("q");
    const out = await runTui(ctxFor(tempRepo(), {}, ":memory:", false), memLedger(), io);
    expect(out.data).toEqual({ ok: false, reason: "no-terminal" });
    expect(calls).toEqual({ draws: 0, closes: 0 });
  });

  test("x then q marks the failing-test card done and closes the terminal once", async () => {
    const { repo, db } = await failingTestRepo();
    const { io, calls } = typed("x", "q");
    const out = await runTui(ctxFor(repo), db, io);
    expect(out.code).toBe(0);
    expect(out.data).toEqual({ cards: 0 });
    expect(states(db)).toEqual([{ state: "done" }]);
    expect(calls.closes).toBe(1);
    expect(calls.draws).toBeGreaterThan(0);
  });

  test("closes the terminal and returns code 1 when the key stream throws", async () => {
    const { repo, db } = await failingTestRepo();
    const { io, calls } = fakeIo(async function* () {
      yield "j";
      throw new Error("input broke");
    });
    const out = await runTui(ctxFor(repo), db, io);
    expect(out.code).toBe(1);
    expect(out.text).toContain("input broke");
    expect(calls.closes).toBe(1);
  });

  test("closes the terminal and returns code 1 when an effect throws", async () => {
    const { repo, db } = await failingTestRepo();
    const { io, calls } = fakeIo(async function* () {
      db.exec("DELETE FROM cards");
      yield "x";
    });
    const out = await runTui(ctxFor(repo), db, io);
    expect(out.code).toBe(1);
    expect(out.text).toContain("unknown card");
    expect(calls.closes).toBe(1);
  });
});

describe("cli", () => {
  test("tui --json is a usage error", async () => {
    const out = await run(["tui", "--json"], ctxFor(tempRepo()), memLedger());
    expect(out.code).toBe(2);
  });
});
