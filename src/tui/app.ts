import type { Card } from "../cards/store.ts";
import { pressKey } from "../run/gates.ts";
import type { Driver } from "../run/open.ts";
import {
  compile,
  emptyTurn,
  type OpenGate,
  type Turn,
  type TurnInput,
  view,
} from "../turns/compile.ts";
import { type Verb, type VerbAction, verbAction } from "../verbs/store.ts";
import { PASTE } from "./screen.ts";

export type UiState = {
  repo: string;
  /** In visual order: see ordered(). */
  cards: Card[];
  selected: number;
  /** Keys of turn cards that appeared during this run and have not been selected yet. */
  unseen: string[];
  /** Keyed by sessionKey; a card with a sessionKey shows its session's turn. */
  turns: Record<string, Turn>;
  mode: "inbox" | "prompt";
  input: string;
  driver: Driver;
  /** The key a gate card waits for a second time before it approves. */
  armed?: { cardKey: string; key: string };
  /** Set in prompt mode when Enter starts a session from this handoff. */
  handoff?: string;
  /**
   * The selection landed on a gate card without the person moving it (the card they had
   * selected went away). A gate key then answers nothing until they move or press Enter, so a
   * repeated key meant for the last gate cannot answer the next one unseen.
   */
  moved?: boolean;
  /** The person's most used actions in this repo, most used first. */
  verbs: Verb[];
  /**
   * A test shortcut that waits for a second press of its digit. argv is the exact command the
   * person was shown: if the shortcuts reorder before the second press, it runs nothing.
   */
  armedVerb?: { key: string; argv: string[] };
  /** Set in prompt mode when Enter resumes this session. */
  resume?: string;
  /** A shortcut's test is running; a second one does not start. */
  testing?: boolean;
  notice?: string;
  /** The key list shows in the main pane. Any key closes it and does nothing else. */
  helpBox: boolean;
};

export const MAX_PANEL = 9;
const MAX_UNSEEN = 200;

export type Section = "needs" | "working" | "done" | "inbox";
export const SECTIONS: readonly Section[] = ["needs", "working", "done", "inbox"];

export function sectionOf(card: Card, unseen: ReadonlySet<string>): Section {
  if (card.kind === "gate") return "needs";
  if (card.key.startsWith("live:")) return "working";
  if (card.kind === "turn" && unseen.has(card.key)) return "done";
  return "inbox";
}

/** Stable partition into the sidebar's sections, so j/k follow the screen from top to bottom. */
export function ordered(cards: Card[], unseen: ReadonlySet<string> | string[]): Card[] {
  const seen = Array.isArray(unseen) ? new Set(unseen) : unseen;
  return SECTIONS.flatMap((section) => cards.filter((card) => sectionOf(card, seen) === section));
}

export type PanelEntry = { n: number; action: VerbAction; count: number };

/** The runnable verbs, in usage order; the entry's position is the digit that runs it. */
export function panel(state: UiState): PanelEntry[] {
  const entries: Omit<PanelEntry, "n">[] = [];
  for (const verb of state.verbs) {
    const action = verbAction(verb);
    if (action) entries.push({ action, count: verb.count });
  }
  return entries.slice(0, MAX_PANEL).map((entry, i) => ({ n: i + 1, ...entry }));
}

export type Effect =
  | { type: "quit" }
  | { type: "refresh" }
  | { type: "done"; key: string }
  | { type: "start"; driver: Driver; prompt: string; resume?: string }
  | { type: "start"; driver: Driver; handoff: string }
  | { type: "test"; argv: string[] }
  | { type: "answer"; sessionKey: string; gateId: string; decision: string };

export const MAX_INPUT = 4000;
const MAX_TURNS = 20;
const GATE_KEYS = new Set(["a", "s", "d", "c"]);
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function initialState(repo: string, cards: Card[]): UiState {
  return {
    repo,
    cards: ordered(cards, []),
    selected: 0,
    unseen: [],
    turns: {},
    mode: "inbox",
    input: "",
    driver: "codex",
    verbs: [],
    helpBox: false,
  };
}

export function withVerbs(state: UiState, verbs: Verb[]): UiState {
  return { ...state, verbs };
}

export function withCards(state: UiState, incoming: Card[]): UiState {
  const known = new Set(state.cards.map((card) => card.key));
  const present = new Set(incoming.map((card) => card.key));
  const fresh = incoming
    .filter(
      (card) =>
        card.kind === "turn" &&
        card.sessionKey !== undefined &&
        !card.key.startsWith("live:") &&
        !known.has(card.key),
    )
    .map((card) => card.key);
  const unseen = [...state.unseen.filter((key) => present.has(key)), ...fresh].slice(-MAX_UNSEEN);
  const cards = ordered(incoming, unseen);
  const key = state.cards[state.selected]?.key;
  const kept = key === undefined ? -1 : cards.findIndex((card) => card.key === key);
  if (kept >= 0) return { ...state, cards, unseen, selected: kept };
  const selected = Math.max(0, Math.min(state.selected, cards.length - 1));
  return { ...state, cards, unseen, selected, moved: cards[selected]?.kind === "gate" };
}

/**
 * Moves the selection. The card the person leaves stops counting as unseen and drops to the
 * inbox; doing it on arrival instead would make the card jump away under the cursor and let j
 * skip the unseen card below it.
 */
function moveTo(state: UiState, target: number): UiState {
  const from = state.cards[state.selected]?.key;
  const to = state.cards[target]?.key;
  const unseen = state.unseen.filter((key) => key !== from);
  if (to === undefined || unseen.length === state.unseen.length) {
    return { ...state, selected: target };
  }
  const cards = ordered(state.cards, unseen);
  return { ...state, unseen, cards, selected: cards.findIndex((card) => card.key === to) };
}

/** Keeps every live session and a bounded history of finished turns. */
export function withTurn(state: UiState, sessionKey: string, input: TurnInput): UiState {
  const turn = compile(state.turns[sessionKey] ?? emptyTurn(), input);
  const { [sessionKey]: _old, ...others } = state.turns;
  const live = new Set(
    state.cards.filter((card) => card.key.startsWith("live:")).map((card) => card.ref),
  );
  const turns = Object.entries({ ...others, [sessionKey]: turn });
  const recent = new Set(turns.filter(([key]) => !live.has(key)).slice(-MAX_TURNS));
  return {
    ...state,
    turns: Object.fromEntries(turns.filter((entry) => live.has(entry[0]) || recent.has(entry))),
  };
}

/** The gate a gate card stands for, if its session still waits on it. */
export function liveGate(state: UiState, card: Card | undefined): OpenGate | undefined {
  if (card?.kind !== "gate" || !card.sessionKey) return undefined;
  const turn = state.turns[card.sessionKey];
  return turn ? view(turn).gates.find((gate) => gate.id === card.ref) : undefined;
}

const DIGIT = /^[1-9]$/;

const sameArgv = (a: string[], b: string[]) =>
  a.length === b.length && a.every((arg, i) => arg === b[i]);

function shortcut(state: UiState, key: string): Step {
  const { notice: _cleared, armed: _armed, armedVerb, ...base } = state;
  const note = (notice: string): Step => ({ state: { ...base, notice }, effects: [] });
  const entry = panel(state)[Number(key) - 1];
  if (armedVerb && armedVerb.key !== key) return note("not run: press the same digit twice to run");
  if (armedVerb) {
    const same = entry?.action.type === "test" && sameArgv(entry.action.argv, armedVerb.argv);
    if (!same) return note("not run: the shortcuts changed, so press the digit again");
    if (state.testing) return note("a test is already running");
    return { state: base, effects: [{ type: "test", argv: armedVerb.argv }] };
  }
  if (!entry) return note(`no shortcut ${key}`);
  const { action } = entry;
  if (action.type === "test") {
    if (state.testing) return note("a test is already running");
    return {
      state: {
        ...base,
        armedVerb: { key, argv: action.argv },
        notice: `run "${action.label}"? press ${key} again`,
      },
      effects: [],
    };
  }
  const resume = action.type === "resume" ? { resume: action.sessionId } : {};
  return {
    state: { ...base, mode: "prompt", input: "", driver: action.driver, ...resume },
    effects: [],
  };
}

const otherDriver = (driver: Driver): Driver => (driver === "codex" ? "claude" : "codex");

type Step = { state: UiState; effects: Effect[] };

function promptKey(state: UiState, key: string): Step {
  const { notice: _cleared, ...base } = state;
  const stay = (next: Partial<UiState>): Step => ({ state: { ...base, ...next }, effects: [] });
  if (key === "escape" || key === "ctrl-c") {
    const { handoff: _handoff, resume: _resume, ...rest } = base;
    return { state: { ...rest, mode: "inbox", input: "" }, effects: [] };
  }
  if (key === "tab") return state.resume ? stay({}) : stay({ driver: otherDriver(state.driver) });
  if (key.startsWith(PASTE)) {
    return stay({ input: (state.input + key.slice(PASTE.length)).slice(0, MAX_INPUT) });
  }
  if (key === "backspace") {
    const kept = [...graphemes.segment(state.input)].slice(0, -1).map((s) => s.segment);
    return stay({ input: kept.join("") });
  }
  if (key === "enter") {
    const { handoff, input, driver, resume } = state;
    if (!handoff && !input.trim()) return stay({ notice: "type a prompt first" });
    const { handoff: _handoff, resume: _resume, ...rest } = base;
    return {
      state: { ...rest, mode: "inbox", input: "" },
      effects: [
        {
          type: "start",
          driver,
          ...(handoff ? { handoff } : { prompt: input.trim(), ...(resume ? { resume } : {}) }),
        } as Effect,
      ],
    };
  }
  const printable = [...graphemes.segment(key)].length === 1;
  if (!printable) return stay({});
  return stay({ input: (state.input + key).slice(0, MAX_INPUT) });
}

function gateKey(state: UiState, key: string): Step {
  const { notice: _cleared, armed, ...base } = state;
  const card = state.cards[state.selected];
  const note = (notice: string): Step => ({ state: { ...base, notice }, effects: [] });
  const gate = liveGate(state, card);
  if (card?.kind !== "gate") return note("select a gate to answer it");
  if (!gate || !card.sessionKey) return note("this gate is no longer open");
  if (state.moved) return note("the selection moved here: press enter first");
  const step = pressKey(gate, key, armed?.cardKey === card.key ? armed.key : undefined);
  switch (step.type) {
    case "confirm":
      return {
        state: { ...base, armed: { cardKey: card.key, key: step.key }, notice: step.line.trim() },
        effects: [],
      };
    case "answer":
      return {
        state: base,
        effects: [
          {
            type: "answer",
            sessionKey: card.sessionKey,
            gateId: card.ref,
            decision: step.decision,
          },
        ],
      };
    case "disarm":
      return note("not approved: press the same key twice to approve");
    default:
      return { state: base, effects: [] };
  }
}

export function reduce(state: UiState, key: string): Step {
  if (state.mode === "prompt") return promptKey(state, key);
  if (key === "?" || state.helpBox) {
    const { notice: _n, armed: _a, armedVerb: _v, ...rest } = state;
    return { state: { ...rest, helpBox: key === "?" && !state.helpBox }, effects: [] };
  }
  if (GATE_KEYS.has(key)) {
    const { armedVerb: _armedVerb, ...rest } = state;
    return gateKey(rest, key);
  }
  if (DIGIT.test(key)) return shortcut(state, key);
  const { notice: _cleared, armed: _armed, armedVerb: _armedVerb, ...base } = state;
  // Only the person's own move or Enter shows they chose the selected card.
  const { moved: _moved, ...chosen } = base;
  const last = state.cards.length - 1;
  const note = (notice: string) => ({ state: { ...base, notice }, effects: [] });
  if (key.startsWith(PASTE)) return note("a paste is not a key here: press n to type a prompt");
  switch (key) {
    case "j":
    case "down":
      return {
        state: moveTo(chosen, Math.min(state.selected + 1, Math.max(0, last))),
        effects: [],
      };
    case "k":
    case "up":
      return { state: moveTo(chosen, Math.max(state.selected - 1, 0)), effects: [] };
    case "n":
      return { state: { ...base, mode: "prompt", input: "" }, effects: [] };
    case "tab":
      return { state: { ...base, driver: otherDriver(state.driver) }, effects: [] };
    case "enter": {
      const card = state.cards[state.selected];
      if (card?.kind !== "handoff") return { state: chosen, effects: [] };
      return { state: { ...chosen, mode: "prompt", input: "", handoff: card.ref }, effects: [] };
    }
    case "x": {
      const card = state.cards[state.selected];
      if (!card) return note("nothing selected");
      if (card.kind === "gate") return note("a gate closes only when you answer it");
      if (card.key.startsWith("live:")) return note("a running turn closes when it ends");
      return { state: base, effects: [{ type: "done", key: card.key }] };
    }
    case "r":
      return { state: base, effects: [{ type: "refresh" }] };
    case "q":
    case "ctrl-c":
      if (key === "q" && state.testing)
        return note("Test running. Wait or press Ctrl-C to stop it and quit.");
      return { state: base, effects: [{ type: "quit" }] };
    default:
      return { state: base, effects: [] };
  }
}
