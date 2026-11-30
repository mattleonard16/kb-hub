import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardStore } from "../src/cards/store.ts";
import { run } from "../src/cli.ts";
import { runTest } from "../src/commands/test.ts";
import { runTui } from "../src/commands/tui.ts";
import type { AgentEvent } from "../src/drivers/types.ts";
import type { Ledger } from "../src/ledger/db.ts";
import {
  initialState,
  ordered,
  reduce,
  type UiState,
  withCards,
  withTurn,
  withVerbs,
} from "../src/tui/app.ts";
import { render, SGR_CODES } from "../src/tui/render.ts";
import { KeyDecoder, keysFrom, type TuiIo } from "../src/tui/screen.ts";
import { width, wrap } from "../src/tui/text.ts";
import type { Verb } from "../src/verbs/store.ts";
import { CLAUDE_ENV, ctxFor, memLedger, tempRepo } from "./helpers.ts";
import { longTurn, recordClaudeTurn, recordCodexTurn } from "./turn-fixtures.ts";

type GateEvent = Extract<AgentEvent, { type: "approval-requested" }>;

const ESC = "\x1b";
const strip = (line: string) =>
  SGR_CODES.reduce((text, code) => text.replaceAll(`${ESC}[${code}m`, ""), line);
const screen = (state: UiState, cols = 100, rows = 30) =>
  render(state, { cols, rows }).map(strip).join("\n");
/** The main pane only: the sidebar also shows every card's title. */
const mainPane = (state: UiState, cols = 100, rows = 30) =>
  render(state, { cols, rows })
    .map((line) => strip(line).slice(Math.min(48, Math.max(28, Math.floor(cols * 0.34)))))
    .join("\n");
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
    const variants: Partial<UiState>[] = [
      {},
      { mode: "prompt", input: "日本語😀".repeat(80) },
      { armedVerb: { key: "1", argv: ["sh", "-c", "日本語😀".repeat(40)] } },
      { notice: "baton: ".concat("日本語😀".repeat(40)) },
    ];
    for (const [cols, rows] of [
      [60, 12],
      [80, 24],
      [120, 40],
      [200, 60],
      [30, 5],
    ] as const) {
      for (const variant of variants) {
        for (let selected = 0; selected < state.cards.length; selected++) {
          const lines = render({ ...state, ...variant, selected }, { cols, rows });
          expect(lines).toHaveLength(rows);
          for (const line of lines) {
            expect(width(strip(line))).toBe(cols);
            expect(strip(line)).not.toContain(ESC);
          }
        }
      }
    }
  });

  test("emits only the allowlisted SGR codes", () => {
    const store = newStore();
    putTurn(store, "s1", "one");
    store.openGate("s2", GATE, null);
    store.openLive("s3", "live");
    let state = initialState("repo", store.inbox());
    state = withEvents(state, "s2", [GATE]);
    const used = new Set<number>();
    for (let selected = 0; selected < state.cards.length; selected++) {
      for (const line of render(
        { ...state, selected, notice: "baton: x" },
        { cols: 100, rows: 30 },
      )) {
        for (const match of line.matchAll(new RegExp(`${ESC}\\[(\\d+)m`, "g"))) {
          used.add(Number(match[1]));
        }
      }
    }
    expect(used.size).toBeGreaterThan(4);
    for (const code of used) expect(SGR_CODES as readonly number[]).toContain(code);
  });

  test("says the terminal is too small and nothing else", () => {
    for (const size of [
      { cols: 30, rows: 5 },
      { cols: 59, rows: 24 },
      { cols: 80, rows: 11 },
    ]) {
      const lines = render(initialState("repo", []), size);
      expect(lines).toHaveLength(size.rows);
      expect(strip(lines[0] ?? "").trim()).toBe("terminal too small");
      expect(lines.slice(1).every((line) => line.trim() === "")).toBe(true);
    }
    expect(strip(render(initialState("repo", []), { cols: 60, rows: 12 })[0] ?? "")).not.toContain(
      "too small",
    );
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
      return render({ ...state, selected }, { cols: 100, rows: 24 })
        .map(strip)
        .join("\n");
    };
    const claude = pane("claude");
    for (const expected of ["ls -la", "+ 0", "done", "tokens 20", "fake-claude"]) {
      expect(claude).toContain(expected);
    }
    const codex = pane("codex");
    for (const expected of ["ls -la", "+ 0", "~ a.txt", "working", "tokens 15"]) {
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
      return render({ ...state, selected }, { cols: 100, rows: 24 })
        .map(strip)
        .join("\n");
    };
    expect(pane("claude")).toContain("GATE · command");
    expect(pane("claude")).toContain("ls -la");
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

describe("reduce: prompt mode", () => {
  const typeInto = (state: UiState, ...keys: string[]) =>
    keys.reduce((s, key) => reduce(s, key).state, state);
  const inPrompt = () => typeInto(initialState("repo", []), "n");

  test("n opens an empty prompt, and printable keys including a, d, c, q, j, x are text", () => {
    const state = typeInto(inPrompt(), "a", "d", "c", "q", "j", "x", " ", "é");
    expect(state.mode).toBe("prompt");
    expect(state.input).toBe("adcqjx é");
    for (const key of ["a", "d", "c", "q", "j", "x"])
      expect(reduce(inPrompt(), key).effects).toEqual([]);
  });

  test("backspace drops the last grapheme, and the input stops at 4000 characters", () => {
    expect(typeInto(inPrompt(), "a", "👨‍👩‍👧", "backspace").input).toBe("a");
    const long = typeInto(inPrompt(), ...Array.from({ length: 4100 }, () => "x"));
    expect(long.input).toHaveLength(4000);
  });

  test("escape and ctrl-c leave the prompt and clear it, and ctrl-c does not quit", () => {
    for (const key of ["escape", "ctrl-c"]) {
      const out = reduce(typeInto(inPrompt(), "h", "i"), key);
      expect(out.effects).toEqual([]);
      expect(out.state).toMatchObject({ mode: "inbox", input: "" });
    }
  });

  test("tab toggles the driver in both modes", () => {
    const state = initialState("repo", []);
    expect(state.driver).toBe("codex");
    expect(reduce(state, "tab").state.driver).toBe("claude");
    expect(reduce(reduce(inPrompt(), "tab").state, "tab").state.driver).toBe("codex");
  });

  test("enter with a prompt gives a start effect and returns to the inbox", () => {
    const state = reduce(typeInto(inPrompt(), "t", "tab", "h", "i"), "enter");
    expect(state.effects).toEqual([{ type: "start", driver: "claude", prompt: "thi" }]);
    expect(state.state).toMatchObject({ mode: "inbox", input: "" });
  });

  test("enter with an empty prompt starts nothing", () => {
    const out = reduce(typeInto(inPrompt(), " "), "enter");
    expect(out.effects).toEqual([]);
    expect(out.state.mode).toBe("prompt");
    expect(out.state.notice).toBe("type a prompt first");
  });

  test("enter on a handoff card opens the prompt for it, and enter starts that handoff", () => {
    const base = initialState("repo", []);
    const card = { ...putTurn(newStore(), "s", "t"), kind: "handoff" as const, ref: "h-3" };
    const open = reduce({ ...base, cards: [card] }, "enter").state;
    expect(open).toMatchObject({ mode: "prompt", handoff: "h-3", input: "" });
    expect(reduce(open, "enter").effects).toEqual([
      { type: "start", driver: "codex", handoff: "h-3" },
    ]);
  });
});

describe("reduce: gate keys", () => {
  const OPTIONS = ["accept", "decline", "cancel"];
  function gateState(over: Partial<GateEvent> = {}) {
    const store = newStore();
    const gate = { ...GATE, options: OPTIONS, ...over };
    store.openGate("s1", gate, null);
    return withEvents(initialState("repo", store.inbox()), "s1", [gate]);
  }

  test("a, d and c on a gate card answer it with that decision", () => {
    expect(reduce(gateState(), "a").effects).toEqual([
      { type: "answer", sessionKey: "s1", gateId: "g1", decision: "accept" },
    ]);
    expect(reduce(gateState(), "d").effects[0]).toMatchObject({ decision: "decline" });
    expect(reduce(gateState(), "c").effects[0]).toMatchObject({ decision: "cancel" });
  });

  test("a key the gate does not offer does nothing", () => {
    expect(reduce(gateState(), "s")).toEqual({ state: gateState(), effects: [] });
  });

  test("a confirm gate arms on the first a, answers on the second, and disarms on another key", () => {
    const armed = reduce(gateState({ confirm: true }), "a");
    expect(armed.effects).toEqual([]);
    expect(armed.state.armed).toEqual({ cardKey: "gate:s1:g1", key: "a" });
    expect(armed.state.notice).toContain("press a again");
    expect(reduce(armed.state, "a").effects).toEqual([
      { type: "answer", sessionKey: "s1", gateId: "g1", decision: "accept" },
    ]);
    expect(reduce(armed.state, "a").state.armed).toBeUndefined();
    const disarmed = reduce(armed.state, "d");
    expect(disarmed.effects).toEqual([]);
    expect(disarmed.state.armed).toBeUndefined();
    expect(disarmed.state.notice).toBe("not approved: press the same key twice to approve");
  });

  test("a paste answers no gate, and in a prompt it is text", () => {
    const pasted = reduce(gateState(), "paste:a\nd");
    expect(pasted.effects).toEqual([]);
    expect(pasted.state.notice).toContain("a paste is not a key");
    const prompt = reduce(reduce(gateState(), "n").state, "paste:fix a\nand d").state;
    expect(prompt).toMatchObject({ mode: "prompt", input: "fix a\nand d" });
  });

  test("a gate the selection falls to after another closes needs enter before a key answers it", () => {
    const store = newStore();
    const first = { ...GATE, options: OPTIONS };
    const second = { ...GATE, id: "g2", options: OPTIONS };
    store.openGate("s1", first, null);
    store.openGate("s2", second, null);
    let state = withEvents(initialState("repo", store.inbox()), "s1", [first]);
    state = withEvents(state, "s2", [second]);
    expect(state.cards[state.selected]?.key).toBe("gate:s1:g1");
    store.closeGate("s1", "g1");
    state = withCards(state, store.inbox());
    expect(state.cards[state.selected]?.key).toBe("gate:s2:g2");
    const stray = reduce(state, "a");
    expect(stray.effects).toEqual([]);
    expect(stray.state.notice).toContain("press enter");
    const chosen = reduce(stray.state, "enter").state;
    expect(reduce(chosen, "a").effects).toEqual([
      { type: "answer", sessionKey: "s2", gateId: "g2", decision: "accept" },
    ]);
  });

  test("movement clears the armed key", () => {
    const armed = reduce(gateState({ confirm: true }), "a").state;
    expect(reduce(armed, "j").state.armed).toBeUndefined();
  });

  test("a key on a non-gate card answers nothing", () => {
    const out = reduce(initialState("repo", cards()), "a");
    expect(out.effects).toEqual([]);
    expect(out.state.notice).toBe("select a gate to answer it");
  });

  function cards() {
    const store = newStore();
    putTurn(store, "s1", "one");
    return store.inbox();
  }

  test("a gate card whose session has no open gate answers nothing", () => {
    const store = newStore();
    store.openGate("s1", GATE, null);
    const out = reduce(initialState("repo", store.inbox()), "a");
    expect(out.effects).toEqual([]);
    expect(out.state.notice).toBe("this gate is no longer open");
  });
});

describe("withTurn", () => {
  test("keeps the turns of the 20 most recent sessions", () => {
    let state = initialState("repo", []);
    for (let i = 0; i < 25; i++) {
      state = withTurn(state, `s${i}`, { type: "turn-started", turnId: "t" });
    }
    state = withTurn(state, "s10", { type: "turn-started", turnId: "t2" });
    const keys = Object.keys(state.turns);
    expect(keys).toHaveLength(20);
    expect(keys).toContain("s10");
    expect(keys).not.toContain("s4");
  });

  test("preserves the waiting gate of an older live session when finished turns pile up", () => {
    const store = newStore();
    store.openLive("waiting", "waiting");
    store.openGate("waiting", GATE, null);
    let state = withTurn(initialState("repo", store.inbox()), "waiting", GATE);
    for (let i = 0; i < 25; i++) {
      state = withTurn(state, `finished${i}`, {
        type: "turn-completed",
        turnId: "t",
        status: "completed",
      });
    }
    expect(Object.keys(state.turns)).toHaveLength(21);
    expect(reduce(state, "d").effects).toEqual([
      { type: "answer", sessionKey: "waiting", gateId: GATE.id, decision: "decline" },
    ]);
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

describe("wrap", () => {
  test("breaks at spaces, so a word is never split across lines", () => {
    expect(wrap("Running the tests again.", 22)).toEqual(["Running the tests", "again."]);
  });

  test("cuts only a word wider than the pane, and every row fits", () => {
    const rows = wrap("ab supercalifragilistic cd", 8);
    expect(rows).toEqual(["ab", "supercal", "ifragili", "stic cd"]);
    for (const row of rows) expect(width(row)).toBeLessThanOrEqual(8);
    for (const row of wrap("漢字漢字漢字 x", 3)) expect(width(row)).toBeLessThanOrEqual(3);
  });
});

/** One chunk on its own, with a lone ESC resolved as the Escape key. */
function decodeKeys(chunk: string): string[] {
  const decoder = new KeyDecoder();
  return [...decoder.feed(chunk), ...decoder.flush()];
}

describe("decodeKeys", () => {
  test("decodes arrows, enter, backspace, ctrl-c, ctrl-d and a lone escape", () => {
    expect(decodeKeys("\x1b[A\x1b[B\x1b[C\x1b[D")).toEqual(["up", "down", "right", "left"]);
    expect(decodeKeys("\r")).toEqual(["enter"]);
    expect(decodeKeys("\x7f")).toEqual(["backspace"]);
    expect(decodeKeys("\x03\x04")).toEqual(["ctrl-c", "ctrl-d"]);
    expect(decodeKeys("\x1b")).toEqual(["escape"]);
    expect(decodeKeys("\t")).toEqual(["tab"]);
  });

  test("a paste marker split after its first byte is still one paste", () => {
    const decoder = new KeyDecoder();
    const keys = [
      ...decoder.feed("\x1b"),
      ...decoder.feed("[200~a"),
      ...decoder.feed("d"),
      ...decoder.feed("\x1b[201~"),
    ];
    expect(keys).toEqual(["paste:ad"]);
  });

  test("a lone escape is a key once flushed or once the next chunk does not continue a marker", () => {
    const flushed = new KeyDecoder();
    expect(flushed.feed("\x1b")).toEqual([]);
    expect(flushed.pending()).toBe(true);
    expect(flushed.flush()).toEqual(["escape"]);
    expect(flushed.pending()).toBe(false);
    const next = new KeyDecoder();
    expect([...next.feed("\x1b"), ...next.feed("x")]).toEqual(["escape", "x"]);
  });

  test("a chunk with several printable keys is one paste, without its control bytes", () => {
    expect(decodeKeys("jj\x00k\x07x\x1b[3~é")).toEqual(["paste:jjkxé"]);
    expect(decodeKeys("fix it\r\nadd docs")).toEqual(["paste:fix it\nadd docs"]);
  });

  test("a paste end marker split across chunks still ends the paste", () => {
    const decoder = new KeyDecoder();
    expect(decoder.feed("\x1b[200~abc\x1b[20")).toEqual([]);
    expect(decoder.feed("1~")).toEqual(["paste:abc"]);
    expect(decoder.feed("q")).toEqual(["q"]);
  });

  test("a paste start marker split across chunks still starts a paste, and a lone ESC is Escape", () => {
    const decoder = new KeyDecoder();
    expect(decoder.feed("\x1b[20")).toEqual([]);
    expect(decoder.feed("0~a\x1b[201~")).toEqual(["paste:a"]);
    expect(decoder.feed("\x1b")).toEqual([]);
    expect(decoder.flush()).toEqual(["escape"]);
  });

  test("text after a paste end in the same read is paste, not keys", () => {
    expect(decodeKeys("\x1b[200~foo\x1b[201~a")).toEqual(["paste:foo", "paste:a"]);
  });

  test("ctrl-c on its own ends a stuck paste, and the rest of that paste is dropped, not keys", () => {
    const decoder = new KeyDecoder();
    expect(decoder.feed("\x1b[200~stuck")).toEqual([]);
    expect(decoder.feed("\x03")).toEqual(["ctrl-c"]);
    expect(decoder.feed("a")).toEqual([]);
    expect(decoder.feed("\x1b[201~")).toEqual([]);
    expect(decoder.feed("j")).toEqual(["j"]);
    const neverEnds = new KeyDecoder();
    neverEnds.feed("\x1b[200~stuck");
    neverEnds.feed("\x03");
    expect(neverEnds.feed("\x03")).toEqual(["ctrl-c"]);
    expect(neverEnds.feed("j")).toEqual(["j"]);
  });

  test("a carried ESC [ that no marker follows does not swallow the next key", () => {
    const decoder = new KeyDecoder();
    expect(decoder.feed("\x1b[")).toEqual([]);
    expect(decoder.feed("q")).toEqual(["q"]);
  });

  test("a bracketed paste is one key even when it spans chunks", () => {
    const decoder = new KeyDecoder();
    expect(decoder.feed("\x1b[200~fix a")).toEqual([]);
    expect(decoder.feed("\nand d\x1b[201~")).toEqual(["paste:fix a\nand d"]);
    expect(decoder.feed("j")).toEqual(["j"]);
  });
});

/** Stdin stand-in: next() stays pending until push(); like Bun, return() waits for a pending read. */
function chunkQueue() {
  const waiting: ((r: IteratorResult<unknown>) => void)[] = [];
  const queued: unknown[] = [];
  let ended = false;
  return {
    push(value: unknown) {
      const waiter = waiting.shift();
      if (waiter) waiter({ value, done: false });
      else queued.push(value);
    },
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise<IteratorResult<unknown>>((resolve) => {
            if (queued.length) resolve({ value: queued.shift(), done: false });
            else if (ended) resolve({ value: undefined, done: true });
            else waiting.push(resolve);
          }),
        return: () =>
          new Promise<IteratorResult<unknown>>((resolve) => {
            ended = true;
            if (waiting.length) waiting.push(() => resolve({ value: undefined, done: true }));
            else resolve({ value: undefined, done: true });
          }),
      };
    },
  };
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("keysFrom", () => {
  test("a lone ESC with no next chunk is Escape after the wait", async () => {
    const queue = chunkQueue();
    const keys = keysFrom(queue, 10);
    queue.push("\x1b");
    expect((await keys.next()).value).toBe("escape");
    await keys.return(undefined);
  });

  test("a paste marker split across chunks inside the wait is one paste", async () => {
    const queue = chunkQueue();
    const keys = keysFrom(queue, 200);
    queue.push("\x1b");
    setTimeout(() => queue.push("[200~ad"), 5);
    setTimeout(() => queue.push("\x1b[201~"), 10);
    expect((await keys.next()).value).toBe("paste:ad");
    await keys.return(undefined);
  });

  test("plain chunks arrive in order, including one after a flush", async () => {
    const queue = chunkQueue();
    const keys = keysFrom(queue, 10);
    const seen: unknown[] = [];
    queue.push("a");
    queue.push("\x1b");
    for (let i = 0; i < 2; i++) seen.push((await keys.next()).value);
    setTimeout(() => queue.push("b"), 30);
    queue.push("c");
    for (let i = 0; i < 2; i++) seen.push((await keys.next()).value);
    expect(seen).toEqual(["a", "escape", "c", "b"]);
    await keys.return(undefined);
  });

  test("stopping while a read is pending does not wait for the next chunk", async () => {
    const queue = chunkQueue();
    const keys = keysFrom(queue, 10);
    queue.push("\x1b");
    expect((await keys.next()).value).toBe("escape");
    const stopped = await Promise.race([keys.return(undefined).then(() => "done"), sleep(200)]);
    expect(stopped).toBe("done");
  });
});

describe("grown panel", () => {
  const verb = (kind: Verb["kind"], arg: string, count = 1): Verb => ({
    kind,
    arg,
    count,
    lastUsed: "",
  });
  const argv = (...parts: string[]) => JSON.stringify(parts);
  const withPanel = (...verbs: Verb[]) => withVerbs(initialState("repo", []), verbs);
  const press = (state: UiState, ...keys: string[]) =>
    keys.reduce((s, key) => reduce(s, key).state, state);

  test("a test shortcut runs only on the same digit twice", () => {
    const armed = reduce(withPanel(verb("test", argv("bun", "test"))), "1");
    expect(armed.effects).toEqual([]);
    expect(armed.state.armedVerb).toEqual({ key: "1", argv: ["bun", "test"] });
    expect(armed.state.notice).toBe('run "test: bun test"? press 1 again');
    const second = reduce(armed.state, "1");
    expect(second.effects).toEqual([{ type: "test", argv: ["bun", "test"] }]);
    expect(second.state.armedVerb).toBeUndefined();
  });

  test("a test shortcut runs nothing when the shortcuts reorder before the second press", () => {
    const armed = reduce(withPanel(verb("test", argv("a"), 2), verb("test", argv("b"))), "1").state;
    const reordered = withVerbs(armed, [verb("test", argv("b"), 3), verb("test", argv("a"), 2)]);
    const second = reduce(reordered, "1");
    expect(second.effects).toEqual([]);
    expect(second.state.notice).toContain("the shortcuts changed");
  });

  test("the command waiting for its second press is shown in full in the right pane", () => {
    const long = ["sh", "-c", `${"x".repeat(150)} END\x1b[2J`];
    const armed = reduce(withPanel(verb("test", JSON.stringify(long))), "1").state;
    const text = render(armed, { cols: 80, rows: 24 }).map(strip).join("");
    expect(text).toContain("press 1 again");
    expect(text.replace(/[ │]/g, "")).toContain("u001b[2J");
    expect(HIDDEN.test(text)).toBe(false);
  });

  test("a different digit or another key disarms a test shortcut and runs nothing", () => {
    const state = withPanel(verb("test", argv("a")), verb("test", argv("b")));
    for (const key of ["2", "j", "x", "paste:1"]) {
      const armed = reduce(state, "1").state;
      const next = reduce(armed, key);
      expect(next.state.armedVerb).toBeUndefined();
      expect(next.effects.filter((e) => e.type === "test")).toEqual([]);
      expect(reduce(next.state, "1").effects).toEqual([]);
    }
  });

  test("a test shortcut does nothing while a test runs", () => {
    const state = { ...withPanel(verb("test", argv("a"))), testing: true };
    const first = reduce(state, "1");
    expect(first.effects).toEqual([]);
    expect(first.state.notice).toBe("a test is already running");
  });

  test("a digit with no entry says so", () => {
    expect(reduce(withPanel(), "3").state.notice).toBe("no shortcut 3");
  });

  test("digits are text in prompt mode, and a paste key runs no shortcut", () => {
    const typed = press(withPanel(verb("test", argv("a"))), "n", "1", "1");
    expect(typed.input).toBe("11");
    const pasted = reduce(withPanel(verb("test", argv("a"))), "paste:12");
    expect(pasted.effects).toEqual([]);
    expect(pasted.state.armedVerb).toBeUndefined();
  });

  test("a run shortcut opens the prompt with its driver and starts nothing until Enter", () => {
    const opened = reduce(withPanel(verb("run", "claude")), "1");
    expect(opened.effects).toEqual([]);
    expect(opened.state.mode).toBe("prompt");
    expect(opened.state.driver).toBe("claude");
    const started = press(opened.state, "h", "i");
    expect(reduce(started, "enter").effects).toEqual([
      { type: "start", driver: "claude", prompt: "hi" },
    ]);
  });

  test("a resume shortcut carries its session id to the start effect, and escape drops it", () => {
    const opened = reduce(withPanel(verb("resume", "codex sess-1")), "1").state;
    expect(opened.resume).toBe("sess-1");
    expect(reduce(opened, "enter").effects).toEqual([]);
    const typed = press(opened, "g", "o");
    expect(reduce(typed, "enter").effects).toEqual([
      { type: "start", driver: "codex", prompt: "go", resume: "sess-1" },
    ]);
    expect(reduce(typed, "escape").state.resume).toBeUndefined();
  });

  test("the panel lists only runnable verbs, in order, and renders escaped labels", () => {
    const state = withPanel(
      verb("accept", "", 9),
      verb("test", argv("echo", "\x1b[2J"), 3),
      verb("test", "old string", 2),
      verb("run", "claude", 1),
    );
    const text = render(state, { cols: 80, rows: 24 }).map(strip);
    expect(text.some((l) => l.includes("Shortcuts"))).toBe(true);
    expect(text.some((l) => l.includes("1 test: echo") && l.includes("×3"))).toBe(true);
    expect(text.some((l) => l.includes("2 new claude session"))).toBe(true);
    expect(text.some((l) => l.includes("old string"))).toBe(false);
    expect(text.join("\n")).not.toContain("\x1b[2J");
  });

  test("the panel keeps the exact size at 80x24, and a small body shows none", () => {
    const state = withPanel(verb("test", argv("echo", "\x1b[2J日本語".repeat(10)), 12345));
    for (const [cols, rows] of [
      [80, 24],
      [60, 12],
    ] as const) {
      const lines = render(state, { cols, rows });
      expect(lines).toHaveLength(rows);
      for (const line of lines) expect(width(strip(line))).toBe(cols);
    }
    expect(screen(state, 60, 12)).not.toContain("Shortcuts");
    expect(screen(state, 80, 17)).not.toContain("Shortcuts");
    expect(screen(state, 80, 18)).toContain("Shortcuts");
  });
});

describe("layout", () => {
  const gateWith = (id: string, summary: string, options: string[]): GateEvent => ({
    ...GATE,
    id,
    summary,
    options,
  });

  test("ordered() puts cards in section order and keeps the order inside a section", () => {
    const store = newStore();
    const a = putTurn(store, "a", "a");
    const b = putTurn(store, "b", "b");
    const fresh = putTurn(store, "c", "c");
    const handoff = { ...putTurn(store, "h", "h"), kind: "handoff" as const, key: "handoff:h-1" };
    const live = store.openLive("l", "live");
    const gate = store.openGate("g", GATE, null);
    const input = [a, handoff, live, b, fresh, gate];
    const keys = (cards: typeof input) => cards.map((c) => c.key);
    expect(keys(ordered(input, [fresh.key]))).toEqual(keys([gate, live, fresh, a, handoff, b]));
    expect(keys(ordered(input, new Set([fresh.key, a.key])))).toEqual(
      keys([gate, live, a, fresh, handoff, b]),
    );
  });

  test("a turn card that appears during the run is done until the person moves off it, then it is inbox", () => {
    const store = newStore();
    const old = putTurn(store, "s1", "old turn");
    let state = initialState("repo", store.inbox());
    expect(state.unseen).toEqual([]);
    const fresh = putTurn(store, "s2", "fresh turn");
    state = withCards(state, store.inbox());
    expect(state.unseen).toEqual([fresh.key]);
    expect(state.cards.map((c) => c.key)).toEqual([fresh.key, old.key]);
    expect(state.cards[state.selected]?.key).toBe(old.key);
    expect(screen(state)).toContain("Done");
    state = reduce(state, "k").state;
    expect(state.cards[state.selected]?.key).toBe(fresh.key);
    expect(state.unseen).toEqual([fresh.key]);
    state = reduce(state, "j").state;
    expect(state.unseen).toEqual([]);
    expect(state.cards[state.selected]?.key).toBe(old.key);
    expect(screen(state)).not.toContain("Done");
  });

  test("j reaches every card even when unseen cards move to the inbox as the person leaves them", () => {
    const store = newStore();
    putTurn(store, "s0", "old");
    let state = initialState("repo", store.inbox());
    for (const id of ["s1", "s2", "s3"]) putTurn(store, id, id);
    state = withCards(state, store.inbox());
    for (let i = 0; i < 5; i++) state = reduce(state, "k").state;
    const visited = new Set<string>();
    for (let i = 0; i < 6; i++) {
      visited.add(state.cards[state.selected]?.key ?? "");
      state = reduce(state, "j").state;
    }
    expect(visited.size).toBe(4);
  });

  test("a live card is not unseen, and its finished turn is", () => {
    const store = newStore();
    let state = initialState("repo", []);
    store.openLive("s1", "live");
    state = withCards(state, store.inbox());
    expect(state.unseen).toEqual([]);
    store.closeLive("s1");
    const done = putTurn(store, "s1", "finished");
    state = withCards(state, store.inbox());
    expect(state.unseen).toEqual([done.key]);
  });

  test("the top bar counts what needs you, what works and what is done, and omits zeros", () => {
    const store = newStore();
    putTurn(store, "s0", "old");
    store.openGate("g", GATE, null);
    store.openLive("l", "live");
    let state = initialState("repo", store.inbox());
    putTurn(store, "s1", "fresh");
    state = withCards(state, store.inbox());
    const top = screen(state).split("\n")[0] ?? "";
    expect(top).toContain("▲ 1 needs you");
    expect(top).toContain("● 1 working");
    expect(top).toContain("+ 1 done");
    expect(top).toContain("baton");
    expect(top).toContain("codex");
    const empty = screen(initialState("repo", [])).split("\n")[0] ?? "";
    expect(empty).not.toContain("needs you");
    expect(empty).not.toContain("working");
  });

  test("the gate box shows only the selected card's gate and that gate's menu", () => {
    const store = newStore();
    const one = gateWith("g1", "rm one", ["accept", "decline"]);
    const two = gateWith("g2", "rm two", ["accept", "acceptForSession", "decline"]);
    store.openGate("s1", one, null);
    store.openGate("s1", two, null);
    const state = withEvents(initialState("repo", store.inbox()), "s1", [one, two]);
    const at = (ref: string) => state.cards.findIndex((c) => c.ref === ref);
    const first = mainPane({ ...state, selected: at("g1") });
    expect(first).toContain("GATE · command");
    expect(first).toContain("rm one");
    expect(first).not.toContain("rm two");
    expect(first).toContain("[a] approve");
    expect(first).not.toContain("[s]");
    const second = mainPane({ ...state, selected: at("g2") });
    expect(second).toContain("rm two");
    expect(second).not.toContain("rm one");
    expect(second).toContain("[s] approve for session");
  });

  test("a non-gate card of a session with open gates says to select the gate card", () => {
    const store = newStore();
    store.openLive("s1", "live");
    store.openGate("s1", GATE, null);
    const state = withEvents(initialState("repo", store.inbox()), "s1", [
      { type: "session-started", vendor: "claude", sessionId: "s1xxxxxx" },
      GATE,
    ]);
    const live = state.cards.findIndex((c) => c.key.startsWith("live:"));
    expect(mainPane({ ...state, selected: live })).toContain("1 gate waits");
  });

  test("the prompt box shows escaped text, the cursor and the tail of long input", () => {
    const base = { ...initialState("repo", []), mode: "prompt" as const };
    const escaped = screen({ ...base, input: `x${EVIL}` });
    expect(escaped).toContain("new codex session");
    expect(escaped).toContain("› x\\x1b[2J");
    expect(escaped).toContain("█");
    expect(escaped.replaceAll("\n", "")).not.toMatch(HIDDEN);
    expect(screen({ ...base, input: `${"a".repeat(300)}END` })).toContain("END█");
    expect(screen({ ...base, handoff: "h-3" })).toContain("continue handoff h-3");
    expect(screen({ ...base, resume: "sess-12345678" })).toContain("resume sess-123");
  });

  test("with no card the main pane welcomes the person and names the next keys", () => {
    const empty = initialState("repo", []);
    const text = screen(empty);
    expect(text).toContain("Nothing waits for you.");
    expect(text).toContain("start a codex session");
    expect(text).toContain("switch to claude");
    expect(text).not.toContain("run a shortcut");
    const claude = screen({ ...empty, driver: "claude" });
    expect(claude).toContain("start a claude session");
    expect(claude).toContain("switch to codex");
    const verb: Verb = { kind: "test", arg: JSON.stringify(["a"]), count: 1, lastUsed: "" };
    expect(screen(withVerbs(empty, [verb]))).toContain("run a shortcut");
  });

  test("the footer leads with the most useful key for the selection", () => {
    const footer = (state: UiState) => screen(state).split("\n").at(-1)?.trim() ?? "";
    expect(footer(initialState("repo", []))).toStartWith("n new session");
    const store = newStore();
    const card = { ...putTurn(store, "s", "t"), kind: "handoff" as const, ref: "h-3" };
    expect(footer({ ...initialState("repo", []), cards: [card] })).toStartWith("enter continue");
    store.openGate("g", GATE, null);
    const gated = withEvents(initialState("repo", store.inbox()), "g", [GATE]);
    const open = { ...gated, moved: false };
    expect(footer(open)).toStartWith("[a] approve");
    expect(footer({ ...open, moved: true })).toStartWith("enter choose this gate");
    expect(footer(open)).toContain("? help");
  });

  test("? shows the key list, any other key closes it and acts on nothing", () => {
    const store = newStore();
    store.openGate("g", GATE, null);
    const gated = {
      ...withEvents(initialState("repo", store.inbox()), "g", [GATE]),
      moved: false,
    };
    const shown = reduce(gated, "?");
    expect(shown.effects).toEqual([]);
    expect(shown.state.helpBox).toBe(true);
    expect(screen(shown.state)).toContain("Any key closes this help");
    const closed = reduce(shown.state, "a");
    expect(closed.effects).toEqual([]);
    expect(closed.state.helpBox).toBe(false);
    expect(reduce(shown.state, "q").effects).toEqual([]);
    expect(reduce(shown.state, "?").state.helpBox).toBe(false);
    expect(reduce(gated, "a").effects).toHaveLength(1);
  });

  test("? is plain text in prompt mode and disarms an armed shortcut", () => {
    const typed = reduce(reduce(initialState("repo", []), "n").state, "?").state;
    expect(typed).toMatchObject({ mode: "prompt", input: "?", helpBox: false });
    const verb: Verb = { kind: "test", arg: JSON.stringify(["a"]), count: 1, lastUsed: "" };
    const armed = reduce(withVerbs(initialState("repo", []), [verb]), "1").state;
    const helped = reduce(armed, "?");
    expect(helped.state.armedVerb).toBeUndefined();
    expect(reduce(helped.state, "1").effects).toEqual([]);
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

  test("an action that fails becomes a notice, and the TUI keeps running", async () => {
    const { repo, db } = await failingTestRepo();
    const frames: string[] = [];
    const { io, calls } = fakeIo(async function* () {
      db.exec("DELETE FROM cards");
      yield "x";
      await Bun.sleep(40);
      yield "q";
    });
    io.draw = (lines) => {
      frames.push(lines.map(strip).join("\n"));
    };
    const out = await runTui(ctxFor(repo), db, io);
    expect(out.code).toBe(0);
    expect(frames.some((f) => f.includes("unknown card"))).toBe(true);
    expect(calls.closes).toBe(1);
  });
});

describe("cli", () => {
  test("tui --json is a usage error", async () => {
    const out = await run(["tui", "--json"], ctxFor(tempRepo()), memLedger());
    expect(out.code).toBe(2);
  });
});
