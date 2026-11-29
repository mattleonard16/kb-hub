import type { Card } from "../cards/store.ts";
import { compile, emptyTurn, type Turn, type TurnInput } from "../turns/compile.ts";

export type UiState = {
  repo: string;
  cards: Card[];
  selected: number;
  /** Keyed by sessionKey; a card with a sessionKey shows its session's turn. */
  turns: Record<string, Turn>;
  notice?: string;
};

export type Effect = { type: "quit" } | { type: "refresh" } | { type: "done"; key: string };

export function initialState(repo: string, cards: Card[]): UiState {
  return { repo, cards, selected: 0, turns: {} };
}

export function withCards(state: UiState, cards: Card[]): UiState {
  const key = state.cards[state.selected]?.key;
  const kept = key === undefined ? -1 : cards.findIndex((card) => card.key === key);
  const selected = kept >= 0 ? kept : Math.max(0, Math.min(state.selected, cards.length - 1));
  return { ...state, cards, selected };
}

export function withTurn(state: UiState, sessionKey: string, input: TurnInput): UiState {
  const turn = compile(state.turns[sessionKey] ?? emptyTurn(), input);
  return { ...state, turns: { ...state.turns, [sessionKey]: turn } };
}

export function reduce(state: UiState, key: string): { state: UiState; effects: Effect[] } {
  const { notice: _cleared, ...base } = state;
  const last = state.cards.length - 1;
  const note = (notice: string) => ({ state: { ...base, notice }, effects: [] });
  switch (key) {
    case "j":
    case "down":
      return {
        state: { ...base, selected: Math.min(state.selected + 1, Math.max(0, last)) },
        effects: [],
      };
    case "k":
    case "up":
      return { state: { ...base, selected: Math.max(state.selected - 1, 0) }, effects: [] };
    case "x": {
      const card = state.cards[state.selected];
      if (!card) return note("nothing selected");
      if (card.kind === "gate") return note("a gate closes only when you answer it");
      return { state: base, effects: [{ type: "done", key: card.key }] };
    }
    case "r":
      return { state: base, effects: [{ type: "refresh" }] };
    case "q":
    case "ctrl-c":
      return { state: base, effects: [{ type: "quit" }] };
    default:
      return { state: base, effects: [] };
  }
}
