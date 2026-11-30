import type { Card } from "../cards/store.ts";
import { menuFor, visible } from "../run/gates.ts";
import { type OpenGate, type TurnSnapshot, view } from "../turns/compile.ts";
import { liveGate, panel, type Section, sectionOf, type UiState } from "./app.ts";
import { cut, width, wrap } from "./text.ts";

/**
 * The only escape codes render() emits: reset, bold, dim, inverse, and the terminal's own red,
 * green, yellow, cyan and bright black, so the person's theme sets the colors.
 */
/** The done mark. Plain ASCII: some terminal fonts draw U+2713 as a square root sign. */
export const DONE = "+";

export const SGR_CODES = [0, 1, 2, 7, 31, 32, 33, 36, 90] as const;
type Sgr = (typeof SGR_CODES)[number];
const [RESET, BOLD, DIM, INVERSE, RED, GREEN, YELLOW, CYAN, GRAY] = SGR_CODES;

/** Text is escaped when a span is made, so a span never holds a raw control character. */
type Span = { text: string; style: readonly Sgr[] };
type Row = Span[];

const sp = (text: string, ...style: Sgr[]): Span => ({ text: visible(text), style });
const rowWidth = (row: Row) => row.reduce((n, span) => n + width(span.text), 0);
const code = (sgr: Sgr) => `\x1b[${sgr}m`;
const paint = (row: Row) =>
  row
    .map(({ text, style }) =>
      style.length === 0 ? text : `${style.map(code).join("")}${text}${code(RESET)}`,
    )
    .join("");
const restyle = (row: Row, ...style: Sgr[]): Row => row.map(({ text }) => ({ text, style }));
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const lastN = <T>(items: T[], n: number): T[] => (n > 0 ? items.slice(-n) : []);

function clip(row: Row, max: number): Row {
  if (max <= 0) return [];
  if (rowWidth(row) <= max) return row;
  const out: Row = [];
  let room = max - 1;
  for (const span of row) {
    if (room <= 0) break;
    const text = cut(span.text, room);
    out.push({ ...span, text });
    room -= width(text);
    if (text !== span.text) break;
  }
  out.push({ text: "…", style: out.at(-1)?.style ?? [] });
  return out;
}

/** Exactly w columns: left, a fill, then right. The right side wins when both do not fit. */
function line(
  w: number,
  left: Row,
  right: Row = [],
  fill = " ",
  fillStyle: readonly Sgr[] = [],
): Row {
  const r = clip(right, w);
  const l = clip(left, w - rowWidth(r));
  const gap = Math.max(0, w - rowWidth(l) - rowWidth(r));
  return [...l, { text: fill.repeat(gap), style: fillStyle }, ...r];
}

const padRows = (rows: Row[], count: number): Row[] => [
  ...rows.slice(0, count),
  ...Array.from({ length: Math.max(0, count - rows.length) }, (): Row => []),
];
const wrapped = (text: string, w: number, ...style: Sgr[]): Row[] =>
  wrap(text, w).map((l) => [sp(l, ...style)]);

/** A body row is a row of text, or a rule that joins the side borders (├──┤). */
type Body = Row | "rule";

function box(opts: {
  w: number;
  h: number;
  border: Sgr;
  body: Body[];
  title?: Row;
  right?: Row;
}): Row[] {
  const { w, h, border, body, title = [], right = [] } = opts;
  const inner = w - 2;
  const edge = (text: string) => sp(text, border);
  const fits = rowWidth(title) + rowWidth(right) + 4 <= inner;
  const top = line(inner, [edge("─"), ...title], fits ? [...right, edge("─")] : [], "─", [border]);
  const rows: Row[] = [[edge("╭"), ...top, edge("╮")]];
  for (let i = 0; i < h - 2; i++) {
    const entry = body[i] ?? [];
    rows.push(
      entry === "rule"
        ? [edge("├"), sp("─".repeat(inner), border), edge("┤")]
        : [edge("│"), ...line(inner, entry), edge("│")],
    );
  }
  rows.push([edge("╰"), sp("─".repeat(inner), border), edge("╯")]);
  return rows.slice(0, h);
}

type Tone = { word: string; style: Sgr[] };

/** The state word for a turn status: what the person needs to know at a glance. */
function toneOf(status: string | undefined): Tone | undefined {
  if (!status) return undefined;
  if (status === "waiting") return { word: "needs you", style: [YELLOW] };
  if (status === "running" || status === "working") return { word: "working", style: [CYAN] };
  if (status === "idle") return { word: "idle", style: [GRAY] };
  if (/^(completed|done|success)/.test(status)) return { word: "done", style: [GREEN] };
  if (/fail|error|interrupt|cancel|declin/.test(status)) return { word: status, style: [RED] };
  return { word: status, style: [] };
}

const toneSpan = (status: string | undefined, prefix = ""): Span[] => {
  const tone = toneOf(status);
  return tone ? [sp(prefix + tone.word, ...tone.style)] : [];
};

const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

const TITLES: Record<Section, string> = {
  needs: "Needs you",
  working: "Working",
  done: "Done",
  inbox: "Inbox",
};

function glyphOf(card: Card, section: Section): { glyph: string; style: Sgr[]; title: Sgr[] } {
  if (section === "needs") return { glyph: "▲", style: [YELLOW], title: [] };
  if (section === "working") return { glyph: "●", style: [CYAN], title: [] };
  if (section === "done") return { glyph: DONE, style: [GREEN, BOLD], title: [BOLD] };
  if (card.kind === "handoff") return { glyph: "⇄", style: [], title: [] };
  if (card.kind === "test") return { glyph: "✗", style: [RED], title: [] };
  return { glyph: "■", style: toneOf(card.status)?.style ?? [GRAY], title: [] };
}

const BAR_COLOR: Record<Section, Sgr> = { needs: YELLOW, working: CYAN, done: GREEN, inbox: GRAY };

function cardRow(card: Card, section: Section, selected: boolean, w: number): Row {
  const { glyph, style, title } = glyphOf(card, section);
  const body = line(w - 1, [sp(" "), sp(glyph, ...style), sp(" "), sp(card.title, ...title)]);
  return selected ? [sp("▌", BAR_COLOR[section]), ...restyle(body, INVERSE)] : [sp(" "), ...body];
}

type Item = { row: Row; selected?: boolean; title?: boolean };

function items(state: UiState, w: number): Item[] {
  const unseen = new Set(state.unseen);
  const out: Item[] = [];
  let current: Section | undefined;
  state.cards.forEach((card, i) => {
    const section = sectionOf(card, unseen);
    if (section !== current) {
      current = section;
      out.push({ row: [sp(` ${TITLES[section]}`, DIM)], title: true });
    }
    const selected = i === state.selected;
    out.push({ row: cardRow(card, section, selected, w), selected });
  });
  return out;
}

/** Keeps the selected row, and its section title when it fits, inside the room. */
function scrolled(all: Item[], room: number): Row[] {
  const sel = Math.max(
    0,
    all.findIndex((item) => item.selected),
  );
  let top = Math.max(0, sel - room + 1);
  const heading = all[sel - 1]?.title ? sel - 1 : undefined;
  if (heading !== undefined && heading < top) top = heading;
  return all.slice(top, top + room).map((item) => item.row);
}

function shortcutRows(state: UiState, w: number, h: number): Body[] {
  const entries = panel(state);
  const shown = Math.min(entries.length, Math.floor((h - 2) / 3) - 2);
  if (h < 16 || shown < 1) return [];
  return [
    "rule",
    [sp(" Shortcuts", DIM)],
    ...entries
      .slice(0, shown)
      .map(
        ({ n, action, count }): Body =>
          line(
            w,
            [sp(" "), sp(String(n), BOLD), sp(` ${action.label}`)],
            [sp(`  ×${count} `, DIM)],
          ),
      ),
  ];
}

function sidebar(state: UiState, w: number, h: number): Row[] {
  const inner = w - 2;
  const shortcuts = shortcutRows(state, inner, h);
  const listed = state.cards.length
    ? scrolled(items(state, inner), h - 2 - shortcuts.length)
    : [[sp(" nothing yet", DIM)]];
  const rows = padRows(listed, h - 2 - shortcuts.length);
  return box({
    w,
    h,
    border: GRAY,
    title: [sp(" Sessions ", DIM)],
    body: [...rows, ...shortcuts],
  });
}

const menuParts = (options: unknown[], label: Sgr[]): Row =>
  menuFor(options)
    .trim()
    .split(/(\[\w\])/)
    .filter(Boolean)
    .map((part) => (/^\[\w\]$/.test(part) ? sp(part, BOLD) : sp(part, ...label)));

/**
 * The gate box holds one gate and its menu, and nothing else's: a session can wait on several
 * gates, and the menu must belong to the gate the keys answer.
 */
function gateBox(gate: OpenGate, w: number, room: number): Row[] {
  const cap = Math.max(1, Math.min(room - 3, Math.floor(room / 2) - 2));
  const lines = wrap(gate.summary, w - 4);
  const shown = lines.slice(0, cap);
  const last = shown.length - 1;
  if (lines.length > shown.length && last >= 0) shown[last] = `${cut(shown[last] ?? "", w - 5)}…`;
  return box({
    w,
    h: shown.length + 3,
    border: YELLOW,
    title: [sp(` GATE · ${gate.kind} `, BOLD)],
    body: [
      ...shown.map((l): Row => [sp(" "), sp(l, BOLD)]),
      [sp(" "), ...menuParts(gate.options, [])],
    ],
  });
}

function activity(s: TurnSnapshot, w: number, room: number): Row[] {
  const message = s.lastMessage ? wrap(s.lastMessage, w - 2) : [];
  const need = message.length ? Math.min(message.length + 1, 4) : 0;
  const commands = lastN(s.commands, Math.min(s.commands.length, Math.floor((room - need) * 0.6)));
  const out: Row[] = commands.map((c) => {
    const status = c.running
      ? sp("… running", CYAN)
      : c.exitCode === 0
        ? sp(`${DONE} 0`, GREEN)
        : sp(`✗ ${c.exitCode ?? "?"}`, RED);
    return line(w, [sp(" "), sp("$ ", DIM), sp(c.command)], [status, sp(" ")]);
  });
  const fileRoom = Math.ceil((room - need - out.length) / 2);
  if (fileRoom > 0) {
    let shown = Math.min(s.files.length, fileRoom);
    if (s.fileCount > shown && shown === fileRoom) shown--;
    for (const path of s.files.slice(0, shown)) out.push([sp(" "), sp("~ ", DIM), sp(path)]);
    if (s.fileCount > shown) out.push([sp(" "), sp(`+${s.fileCount - shown} more files`, DIM)]);
  }
  const msgRoom = room - out.length;
  if (message.length && msgRoom >= 2) {
    out.push(line(w, [sp(" ─ message ", DIM)], [], "─", [DIM]));
    const shown = message.slice(0, msgRoom - 1);
    const last = shown.length - 1;
    if (message.length > shown.length) shown[last] = `${cut(shown[last] ?? "", w - 3)}…`;
    for (const l of shown) out.push([sp(" "), sp(l)]);
  }
  return out;
}

function tailRows(s: TurnSnapshot): Row[] {
  const rows: Row[] = s.errors.slice(-2).map((message) => [sp(` ! ${message}`, RED)]);
  if (s.usage) {
    const { totalTokens, inputTokens, outputTokens } = s.usage;
    const text = `tokens ${thousands(totalTokens)} · in ${thousands(inputTokens)} · out ${thousands(outputTokens)}`;
    rows.push([sp(` ${text}`, DIM)]);
  }
  return rows;
}

type Content = { title: Row; right: Row; rows: Row[] };

function turnContent(
  state: UiState,
  card: Card,
  s: TurnSnapshot,
  w: number,
  room: number,
): Content {
  const driver = s.vendor ?? state.driver;
  const title = [
    sp(
      " " +
        [driver, s.model ?? "model unknown", s.sessionId?.slice(0, 8) ?? "no session"].join(" · ") +
        " ",
      BOLD,
    ),
  ];
  const right = toneSpan(s.status).length ? [sp(" "), ...toneSpan(s.status), sp(" ")] : [];
  const head: Row[] = [];
  if (card.kind === "gate") {
    const gate = s.gates.find((g) => g.id === card.ref);
    if (gate) head.push(...gateBox(gate, w, room));
    else head.push([sp(" this gate is no longer open", YELLOW)]);
  } else if (s.gates.length > 0) {
    const n = s.gates.length;
    head.push([
      sp(` ▲ ${n}${n === 1 ? " gate waits" : " gates wait"}: select the ▲ card to answer`, YELLOW),
    ]);
  }
  const tail = lastN(tailRows(s), room - head.length);
  const middle = room - head.length - tail.length;
  const rows = [
    ...head,
    ...padRows(activity(s, w, Math.max(0, middle)), Math.max(0, middle)),
    ...tail,
  ];
  return { title, right, rows };
}

const KIND_TITLE = (card: Card) =>
  card.kind === "handoff"
    ? `handoff ${card.ref}`
    : card.kind === "test"
      ? "tests failed"
      : card.kind === "gate"
        ? "gate"
        : "turn";

function cardContent(card: Card, w: number, room: number): Content {
  const rows: Row[] = wrapped(card.title, w - 2, BOLD)
    .slice(0, 3)
    .map((r) => [sp(" "), ...r]);
  if (card.status) rows.push([sp(" status "), ...toneSpan(card.status)]);
  const counts = Object.entries(card.counts)
    .map(([name, n]) => `${name} ${n}`)
    .join(" · ");
  if (counts) rows.push([sp(` ${counts}`, DIM)]);
  const pathRoom = Math.max(0, Math.floor((room - rows.length) / 2));
  const shown = Math.min(card.paths.length, pathRoom - (card.paths.length > pathRoom ? 1 : 0));
  for (const path of card.paths.slice(0, Math.max(0, shown))) {
    rows.push([sp(" "), sp("~ ", DIM), sp(path)]);
  }
  if (card.paths.length > shown && pathRoom > 0) {
    rows.push([sp(" "), sp(`+${card.paths.length - Math.max(0, shown)} more`, DIM)]);
  }
  if (card.kind === "handoff")
    rows.push([sp(" "), sp("enter", BOLD), sp("  continue from this handoff", DIM)]);
  const detail = wrapped(card.detail ?? "", w - 2).slice(0, Math.max(0, room - rows.length));
  rows.push(...detail.map((r): Row => [sp(" "), ...r]));
  return {
    title: [sp(` ${KIND_TITLE(card)} `, BOLD)],
    right: toneSpan(card.status).length ? [sp(" "), ...toneSpan(card.status), sp(" ")] : [],
    rows,
  };
}

function welcome(state: UiState, w: number, room: number): Content {
  const other = state.driver === "codex" ? "claude" : "codex";
  const hint = (key: string, label: string): Row => [sp(key.padEnd(5), BOLD), sp(label, DIM)];
  const lines: Row[] = [
    [sp("Nothing waits for you.", BOLD)],
    [],
    hint("n", `start a ${state.driver} session`),
    hint("tab", `switch to ${other}`),
    ...(panel(state).length ? [hint("1-9", "run a shortcut")] : []),
  ];
  const left = Math.max(0, Math.floor((w - Math.max(...lines.map(rowWidth))) / 2));
  const top = Math.max(0, Math.floor((room - lines.length) / 2));
  const rows = [
    ...Array.from({ length: top }, (): Row => []),
    ...lines.map((l): Row => [sp(" ".repeat(left)), ...l]),
  ];
  return { title: [sp(" baton ", BOLD)], right: [], rows };
}

function armedContent(armed: { key: string; argv: string[] }, w: number, room: number): Content {
  // The footer can cut a long command, so the command waiting for its second press is shown
  // here in full, as its exact arguments.
  const text: Row[] = [
    ...wrapped(`press ${armed.key} again to run it; any other key cancels`, w - 4, BOLD),
    ...wrapped(JSON.stringify(armed.argv), w - 4),
  ].map((r): Row => [sp(" "), ...r]);
  const shown = text.slice(0, Math.max(1, room - 2));
  const rows = box({
    w,
    h: shown.length + 2,
    border: YELLOW,
    title: [sp(" run this command? ", BOLD)],
    body: shown,
  });
  return { title: [sp(" shortcut ", BOLD)], right: [], rows };
}

/** The end of the typed text stays visible, so the person sees what they are typing. */
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function promptBox(state: UiState, w: number): Row[] {
  const name = state.handoff
    ? `continue handoff ${state.handoff}`
    : state.resume
      ? `resume ${state.resume.slice(0, 8)}`
      : `new ${state.driver} session`;
  const typed = [...graphemes.segment(visible(state.input))].map((s) => s.segment);
  const shown = typed.slice(-Math.max(0, w - 2 - 1 - 2 - 1)).join("");
  const hintOnly = state.handoff && !state.input;
  return box({
    w,
    h: 3,
    border: CYAN,
    title: [sp(` ${name} `, BOLD)],
    right: [
      sp(
        state.resume ? " enter resume · esc cancel " : " enter start · tab driver · esc cancel ",
        DIM,
      ),
    ],
    body: [
      [
        sp(" "),
        sp("› ", BOLD),
        sp(shown),
        ...(hintOnly ? [sp("press enter to start from this handoff", DIM)] : []),
        sp("█"),
      ],
    ],
  });
}

function mainPane(state: UiState, w: number, h: number): Row[] {
  const inner = w - 2;
  const prompt = state.mode === "prompt" ? promptBox(state, inner) : [];
  const room = h - 2 - prompt.length;
  const card = state.cards[state.selected];
  const turn = card?.sessionKey ? state.turns[card.sessionKey] : undefined;
  const content = state.helpBox
    ? helpContent(room)
    : state.armedVerb
      ? armedContent(state.armedVerb, inner, room)
      : !card
        ? welcome(state, inner, room)
        : turn
          ? turnContent(state, card, view(turn), inner, room)
          : cardContent(card, inner, room);
  return box({
    w,
    h,
    border: GRAY,
    title: content.title,
    right: content.right,
    body: [...padRows(content.rows, room), ...prompt],
  });
}

const HELP: [key: string, label: string][] = [
  ["j/k", "move down and up the list (arrows work too)"],
  ["a d c", "answer a gate: approve, deny, cancel turn"],
  ["s", "approve for the session (Codex gates only)"],
  ["enter", "choose a moved gate, or continue a handoff"],
  ["n", "start a session in the current driver"],
  ["tab", "switch driver between codex and claude"],
  ["1-9", "run a shortcut; a test needs the digit twice"],
  ["x", "mark a card done"],
  ["r", "refresh handoffs and tests"],
  ["?", "show or hide this help"],
  ["q", "quit"],
];

function helpContent(room: number): Content {
  const rows: Row[] = [
    [sp(" Keys. Any key closes this help and does nothing else.", DIM)],
    [],
    ...HELP.map(([key, label]): Row => [sp(" "), sp(key.padEnd(7), BOLD), sp(label)]),
  ];
  return { title: [sp(" keys ", BOLD)], right: [], rows: rows.slice(0, Math.max(0, room)) };
}

function topBar(state: UiState, cols: number): Row {
  const unseen = new Set(state.unseen);
  const count = (section: Section) =>
    state.cards.filter((card) => sectionOf(card, unseen) === section).length;
  const stat = (n: number, glyph: string, word: string, style: Sgr): Row =>
    n > 0 ? [sp(`${glyph} ${n} ${word}`, style)] : [];
  const parts = [
    stat(count("needs"), "▲", "needs you", YELLOW),
    stat(count("working"), "●", "working", CYAN),
    stat(count("done"), DONE, "done", GREEN),
  ].filter((part) => part.length > 0);
  const mid = parts.flatMap((part, i): Row => (i === 0 ? part : [sp("   "), ...part]));
  const left: Row = [sp(" "), sp("▌", CYAN), sp("baton", BOLD), sp(`  ${state.repo}`)];
  const right: Row = [sp(state.driver, BOLD), sp(" ")];
  const middle = mid.length ? mid : [sp("nothing waiting", DIM)];
  const start = clamp(Math.floor((cols - rowWidth(middle)) / 2), rowWidth(left) + 2, cols);
  const front = line(start, left);
  return line(cols, [...front, ...middle], right);
}

function chips(pairs: [key: string, label: string][]): Row[] {
  return pairs.map(([key, label]) => [sp(key, BOLD), sp(` ${label}`, DIM)]);
}

function footerChips(state: UiState): Row[] {
  if (state.helpBox) return chips([["any key", "close help"]]);
  if (state.mode === "prompt") {
    if (state.resume)
      return chips([
        ["enter", "resume"],
        ["esc", "cancel"],
      ]);
    return chips([
      ["enter", "start"],
      ["tab", "driver"],
      ["esc", "cancel"],
    ]);
  }
  const card = state.cards[state.selected];
  const gate = liveGate(state, card);
  const tail = chips([
    ["j/k", "move"],
    ["?", "help"],
    ["q", "quit"],
  ]);
  if (gate && state.moved) return [...chips([["enter", "choose this gate"]]), ...tail];
  if (gate) {
    const menu = menuFor(gate.options)
      .trim()
      .split(/\s{2,}/)
      .filter(Boolean)
      .map((entry): Row => {
        const [key = "", ...label] = entry.split(" ");
        return [sp(key, BOLD), sp(` ${label.join(" ")}`, DIM)];
      });
    return [...menu, ...tail];
  }
  const lead: [string, string][] = !card
    ? []
    : card.kind === "handoff"
      ? [["enter", "continue"]]
      : card.key.startsWith("live:") || card.kind === "gate"
        ? []
        : [["x", "done"]];
  return chips([
    ...lead,
    ["n", "new session"],
    ["tab", "driver"],
    ["j/k", "move"],
    ["?", "help"],
    ["q", "quit"],
    ...(card ? ([["r", "refresh"]] as [string, string][]) : []),
  ]);
}

function footer(state: UiState, cols: number): Row {
  const notice: Row = state.notice
    ? [
        sp(
          state.notice,
          YELLOW,
          ...(state.notice.startsWith("baton:") || state.notice.startsWith("could not")
            ? [BOLD]
            : []),
        ),
        sp(" "),
      ]
    : [];
  const noticeRoom = Math.max(0, cols - 2);
  const right = clip(notice, noticeRoom);
  const room = cols - 1 - rowWidth(right) - 2;
  const left: Row = [sp(" ")];
  let used = 0;
  for (const chip of footerChips(state)) {
    const gap = used === 0 ? 0 : 2;
    if (used + gap + rowWidth(chip) > room) break;
    if (gap) left.push(sp("  "));
    left.push(...chip);
    used += gap + rowWidth(chip);
  }
  return line(cols, left, right);
}

const MIN_COLS = 60;
const MIN_ROWS = 12;

/** Exactly rows lines of exactly cols columns once the SGR codes are removed. */
export function render(state: UiState, size: { cols: number; rows: number }): string[] {
  const { cols, rows } = size;
  if (rows <= 0) return [];
  if (cols < MIN_COLS || rows < MIN_ROWS) {
    return Array.from({ length: rows }, (_, i) =>
      paint(line(Math.max(0, cols), i === 0 ? [sp("terminal too small")] : [])),
    );
  }
  const body = rows - 2;
  const leftWidth = clamp(Math.floor(cols * 0.34), 28, 48);
  const left = sidebar(state, leftWidth, body);
  const right = mainPane(state, cols - leftWidth, body);
  return [
    paint(topBar(state, cols)),
    ...left.map((row, i) => paint([...row, ...(right[i] ?? [])])),
    paint(footer(state, cols)),
  ];
}
