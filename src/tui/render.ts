import type { Card, CardKind } from "../cards/store.ts";
import { menuFor, visible } from "../run/gates.ts";
import { type TurnSnapshot, view } from "../turns/compile.ts";
import { liveGate, panel, type UiState } from "./app.ts";
import { fit, width, wrap } from "./text.ts";

const INVERSE = "\x1b[7m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

const GLYPH: Record<CardKind, string> = { gate: "▲", turn: "■", handoff: "⇄", test: "✗" };
const LIVE_GLYPH = "●";
const GATE_HINTS = "  j/k move  q quit";
const PROMPT_HINTS = " enter start · tab driver · esc cancel";
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** A pane line is text plus an optional SGR prefix; the text is escaped when it is fitted. */
type Line = [text: string, style?: string];

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const styled = (text: string, style?: string) => (style ? `${style}${text}${RESET}` : text);

/** At most `room` lines for a list; the last line says how many items were left out. */
function listed(
  items: string[],
  total: number,
  room: number,
  row: (item: string) => string,
  more: (n: number) => string,
): Line[] {
  if (room < 1) return [];
  let shown = Math.min(items.length, room);
  if (total > shown && shown === room) shown--;
  const lines: Line[] = items.slice(0, shown).map((item) => [row(item)]);
  if (total > shown) lines.push([more(total - shown)]);
  return lines;
}

/**
 * The selected gate card shows its own gate and menu, and nothing else's: a session can wait on
 * several gates, and the menu must belong to the gate the keys answer.
 */
function gateLines(s: TurnSnapshot, w: number, gateId: string | undefined): Line[] {
  if (gateId !== undefined) {
    const gate = s.gates.find((g) => g.id === gateId);
    if (!gate) return [["this gate is no longer open"]];
    const lines: Line[] = wrap(`▲ GATE ${gate.kind}: ${gate.summary}`, w).map((l) => [l, BOLD]);
    return [...lines, [menuFor(gate.options)]];
  }
  if (s.gates.length === 0) return [];
  const first = s.gates[0];
  const lines: Line[] = first
    ? wrap(`▲ GATE ${first.kind}: ${first.summary}`, w).map((l) => [l, BOLD])
    : [];
  const more = s.gates.length > 1 ? ` (+${s.gates.length - 1} more)` : "";
  return [...lines, [`select its ▲ card to answer${more}`]];
}

function turnPane(s: TurnSnapshot, w: number, body: number, gateId?: string): Line[] {
  const out: Line[] = [
    [`${s.status} · ${s.model ?? "model unknown"} · ${s.sessionId?.slice(0, 8) ?? "no session"}`],
    ...gateLines(s, w, gateId),
  ];
  const tail: Line[] = s.errors.slice(-2).map((message) => [`! ${message}`]);
  if (s.usage) {
    const { inputTokens, outputTokens, totalTokens } = s.usage;
    tail.push([`tokens ${totalTokens} (in ${inputTokens}, out ${outputTokens})`]);
  }
  const room = () => body - out.length - tail.length;
  const commandRows = Math.floor(Math.floor(room() / 2) / 2);
  for (const row of s.commands.slice(-Math.max(0, commandRows))) {
    out.push([`$ ${row.command}`]);
    if (row.running) out.push(["  … running"]);
    else out.push([row.exitCode === 0 ? "  ✓ exit 0" : `  ✗ exit ${row.exitCode ?? "?"}`]);
  }
  out.push(
    ...listed(
      s.files,
      s.fileCount,
      Math.floor(room() / 2),
      (path) => `~ ${path}`,
      (n) => `+${n} more files`,
    ),
  );
  for (const line of wrap(s.lastMessage, w).slice(0, Math.max(0, room()))) out.push([line]);
  return [...out, ...tail];
}

function cardPane(card: Card, w: number, body: number): Line[] {
  const out: Line[] = wrap(card.title, w)
    .slice(0, 3)
    .map((line) => [line]);
  if (card.status) out.push([`status ${card.status}`]);
  const counts = Object.entries(card.counts)
    .map(([name, n]) => `${name} ${n}`)
    .join(" · ");
  const pathRoom = Math.floor((body - out.length - (counts ? 1 : 0)) / 2);
  out.push(
    ...listed(
      card.paths,
      card.paths.length,
      pathRoom,
      (path) => `~ ${path}`,
      (n) => `+${n} more`,
    ),
  );
  if (counts) out.push([counts]);
  for (const line of wrap(card.detail ?? "", w).slice(0, Math.max(0, body - out.length))) {
    out.push([line]);
  }
  return out;
}

function rightPane(state: UiState, w: number, body: number): Line[] {
  // The footer can cut a long command, so the command waiting for its second press is shown
  // here in full, as its exact arguments.
  if (state.armedVerb) {
    const { key, argv } = state.armedVerb;
    return [
      [`run this command? press ${key} again; any other key cancels`, BOLD],
      ...wrap(JSON.stringify(argv), w).map((line): Line => [line]),
    ].slice(0, body) as Line[];
  }
  const card = state.cards[state.selected];
  if (!card) return [];
  const turn = card.sessionKey ? state.turns[card.sessionKey] : undefined;
  if (!turn) return cardPane(card, w, body);
  return turnPane(view(turn), w, body, card.kind === "gate" ? card.ref : undefined);
}

const PANEL_MIN_BODY = 12;

function panelLines(state: UiState, w: number, body: number): string[] {
  const entries = panel(state);
  if (body < PANEL_MIN_BODY || entries.length === 0) return [];
  const room = Math.floor(body / 3);
  const rows = entries.slice(0, room - 1).map(({ n, action, count }) => {
    const suffix = `  ×${count}`;
    return fit(`${n} ${action.label}`, w - width(suffix)) + suffix;
  });
  return [styled(fit("your shortcuts", w), DIM), ...rows];
}

function leftPane(state: UiState, w: number, body: number): string[] {
  const shortcuts = panelLines(state, w, body);
  const rows = body - shortcuts.length;
  const blank = fit("", w);
  const cards = cardLines(state, w, rows);
  return [...cards, ...Array.from({ length: rows - cards.length }, () => blank), ...shortcuts];
}

function cardLines(state: UiState, w: number, body: number): string[] {
  if (state.cards.length === 0) return [fit("no cards: nothing waits for you", w)];
  const top = state.selected >= body ? state.selected - body + 1 : 0;
  return state.cards.slice(top, top + body).map((card, i) => {
    const selected = top + i === state.selected;
    const glyph = card.key.startsWith("live:") ? LIVE_GLYPH : GLYPH[card.kind];
    const text = fit(`${selected ? "▸ " : "  "}${glyph} ${card.title}`, w);
    return selected ? styled(text, INVERSE) : text;
  });
}

/** The end of the typed text stays visible, so the person sees what they are typing. */
function promptFooter(state: UiState, cols: number): string {
  const target = state.handoff
    ? ` handoff ${state.handoff} ·`
    : state.resume
      ? ` resume ${state.resume.slice(0, 8)} ·`
      : "";
  const hints = `${target}${PROMPT_HINTS}`;
  const tail = state.notice ? `${hints}  ·  ${state.notice}` : hints;
  const room = Math.max(12, cols - width(visible(tail)));
  const prefix = `${state.driver} › `;
  const typed = [...graphemes.segment(visible(state.input))].map((s) => s.segment);
  const shown = typed.slice(-Math.max(0, room - width(prefix))).join("");
  return fit(`${prefix}${shown}`, room) + tail;
}

function footerFor(state: UiState, cols: number): string {
  if (state.mode === "prompt") return promptFooter(state, cols);
  const gate = liveGate(state, state.cards[state.selected]);
  const hints = gate
    ? state.moved
      ? " enter choose this gate  j/k move  q quit"
      : `${menuFor(gate.options)}${GATE_HINTS}`
    : ` j/k move  n new  tab ${state.driver}  x done  r refresh  q quit`;
  return state.notice ? `${hints}  ·  ${state.notice}` : hints;
}

/** Exactly `rows` lines of exactly `cols` columns once the four SGR codes are removed. */
export function render(state: UiState, size: { cols: number; rows: number }): string[] {
  const { cols, rows } = size;
  if (rows <= 0) return [];
  if (cols < 40 || rows < 8) {
    return Array.from({ length: rows }, (_, i) => fit(i === 0 ? "terminal too small" : "", cols));
  }
  const body = rows - 2;
  const leftWidth = clamp(Math.floor(cols * 0.38), 20, 56);
  const rightWidth = cols - leftWidth - 1;
  const open = state.cards.filter((card) => card.state === "open").length;
  const left = leftPane(state, leftWidth, body);
  const right = rightPane(state, rightWidth - 1, body);
  return [
    styled(fit(` baton · ${state.repo} · ${open} waiting · ${state.driver}`, cols), INVERSE),
    ...Array.from({ length: body }, (_, i) => {
      const [text = "", style] = right[i] ?? [];
      return `${left[i] ?? fit("", leftWidth)}│${styled(fit(` ${text}`, rightWidth), style)}`;
    }),
    styled(fit(footerFor(state, cols), cols), DIM),
  ];
}
