import { type Card, CardStore } from "../src/cards/store.ts";
import type { AgentEvent } from "../src/drivers/types.ts";
import { openLedger } from "../src/ledger/db.ts";
import {
  initialState,
  reduce,
  type UiState,
  withCards,
  withTurn,
  withVerbs,
} from "../src/tui/app.ts";
import { render } from "../src/tui/render.ts";
import type { Verb } from "../src/verbs/store.ts";

/**
 * Prints a few frames of baton tui in real colors, built from the pure functions only: no
 * driver starts and the terminal mode does not change. Usage: bun scripts/tui-preview.ts [cols] [rows]
 */
// Defaults to the terminal's own size, so the preview looks like baton tui will.
const cols = Number(Bun.argv[2] ?? process.stdout.columns ?? 100);
const rows = Number(Bun.argv[3] ?? Math.max(12, (process.stdout.rows ?? 29) - 1));
if (!Number.isInteger(cols) || !Number.isInteger(rows)) {
  console.error("usage: bun scripts/tui-preview.ts [cols] [rows]");
  process.exit(2);
}

let tick = Date.parse("2026-11-27T12:00:00Z");
const clock = () => {
  tick += 1000;
  return new Date(tick);
};
const store = new CardStore(openLedger(":memory:"), "/work/shop-api", clock);

const literal = (kind: "handoff" | "test", ref: string, title: string, status?: string): Card => ({
  key: `${kind}:${ref}`,
  kind,
  ref,
  runId: null,
  state: "open",
  ...(status ? { status } : {}),
  paths: [],
  counts: kind === "test" ? { passed: 41, failed: 2 } : {},
  title,
  created: "2026-11-27T12:00:00.000Z",
  updated: "2026-11-27T12:00:00.000Z",
});

const feed = (state: UiState, sessionKey: string, events: AgentEvent[]) =>
  events.reduce((s, event) => withTurn(s, sessionKey, event), state);

const started = (sessionId: string): AgentEvent[] => [
  { type: "session-started", vendor: "claude", sessionId, model: "claude-fable-5" },
  { type: "turn-started", turnId: "t1" },
];

const label = (text: string) => console.log(`\x1b[2m${text}\x1b[0m`);
const show = (title: string, state: UiState) => {
  label(`── ${title} (${cols}x${rows})`);
  console.log(render(state, { cols, rows }).join("\n"));
  console.log();
};

show("empty inbox", initialState("shop-api", []));

store.putTurn({
  sessionKey: "s-old",
  sessionId: "old00000-0000",
  turnId: "t0",
  runId: null,
  status: "completed",
  paths: ["src/cart.ts", "src/cart.test.ts"],
  counts: { commands: 3 },
  title: "claude: add a cart total",
  detail: "Added cartTotal() and two tests.",
});
const gate = {
  type: "approval-requested",
  id: "g1",
  kind: "command",
  summary: "rm -rf node_modules && bun install --frozen-lockfile",
  options: ["accept", "decline", "cancel"],
  raw: null,
} satisfies AgentEvent;
store.openGate("s-gate", gate, null);
store.openLive("s-gate", "claude: fix the failing checkout test");
const base = initialState("shop-api", []);
let waiting = withCards(base, [
  ...store.inbox(),
  literal("test", "7", "tests failed: bun test", "failed"),
  literal("handoff", "h-2", "handoff h-2: move the cart to the new pricing API"),
]);
waiting = withCards(waiting, [
  ...store.inbox(),
  ...[
    store.putTurn({
      sessionKey: "s-done",
      sessionId: "done0000-0000",
      turnId: "t1",
      runId: null,
      status: "completed",
      paths: ["README.md"],
      counts: { commands: 1 },
      title: "claude: update the readme",
    }),
  ],
  literal("test", "7", "tests failed: bun test", "failed"),
  literal("handoff", "h-2", "handoff h-2: move the cart to the new pricing API"),
]);
waiting = feed({ ...waiting, driver: "claude" }, "s-gate", [
  ...started("8c824504-d448"),
  { type: "command", command: "bun test checkout", finished: true, exitCode: 1 },
  { type: "agent-message", text: "The checkout test fails on a stale lockfile. I will reinstall." },
  gate,
]);
const { moved: _moved, ...chosen } = waiting;
const gateAt = waiting.cards.findIndex((card) => card.kind === "gate");
show("a Claude session waits on a gate", { ...chosen, selected: gateAt });
show("the earlier turn, done", {
  ...waiting,
  selected: waiting.cards.findIndex((c) => c.key.startsWith("turn:old")),
});

const working = feed(
  withCards(
    initialState("shop-api", []),
    (() => {
      store.closeGate("s-gate", "g1");
      return store.inbox().filter((card) => card.key.startsWith("live:"));
    })(),
  ),
  "s-gate",
  [
    ...started("8c824504-d448"),
    { type: "command", command: "bun install", finished: true, exitCode: 0 },
    { type: "command", command: "bun test checkout", finished: false },
    { type: "file-change", paths: ["src/checkout.ts", "src/checkout.test.ts", "package.json"] },
    {
      type: "agent-message",
      text: "Reinstalled the dependencies. Running the checkout tests again.",
    },
    {
      type: "turn-completed",
      turnId: "t1",
      status: "running",
      usage: { inputTokens: 39400, outputTokens: 130, totalTokens: 39530 },
    },
  ],
);
show("a running session", { ...working, driver: "claude" });

const verbs: Verb[] = [
  { kind: "test", arg: JSON.stringify(["bun", "test"]), count: 12, lastUsed: "" },
  { kind: "run", arg: "claude", count: 5, lastUsed: "" },
  { kind: "resume", arg: "codex sess-4f2a91", count: 2, lastUsed: "" },
];
const prompting = reduce(withVerbs({ ...working, driver: "claude" }, verbs), "n").state;
show("prompt mode", { ...prompting, input: "fix the flaky retry test and explain why it flaked" });
show("an armed shortcut", reduce(withVerbs(initialState("shop-api", []), verbs), "1").state);
