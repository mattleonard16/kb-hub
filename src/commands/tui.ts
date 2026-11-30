import { basename } from "node:path";
import { CardStore } from "../cards/store.ts";
import { errorText } from "../drivers/events.ts";
import type { Ledger } from "../ledger/db.ts";
import { type Ctx, invalid, isPerson, type Outcome, ok } from "../lib/context.ts";
import { openDriver } from "../run/open.ts";
import { type Effect, initialState, reduce, withCards, withTurn, withVerbs } from "../tui/app.ts";
import { render } from "../tui/render.ts";
import { type TuiIo, terminalIo } from "../tui/screen.ts";
import { LiveSessions, type Opener } from "../tui/sessions.ts";
import { MAX_VERBS, topVerbs } from "../verbs/store.ts";
import { requireRoot } from "./root.ts";
import { runTest } from "./test.ts";

const FRAME_MS = 16;
const SIGNAL_CLOSE_MS = 3000;

/**
 * `baton tui`: the inbox in a two-pane terminal. It starts an agent only when the person
 * presses Enter on a prompt, and answers a gate only on the person's key. `open` replaces the
 * real drivers in tests.
 */
export async function runTui(
  ctx: Ctx,
  db: Ledger,
  io?: TuiIo,
  open: Opener = (driver, start) => openDriver(ctx, driver, start),
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<Outcome> {
  if (!isPerson(ctx)) {
    return invalid(
      { ok: false, reason: ctx.identity.agent ? "agent-session" : "no-terminal" },
      "baton: an agent session starts only on the person's action in their own terminal.",
    );
  }
  if (!io && process.stdout.isTTY !== true) {
    return invalid({ ok: false, reason: "no-terminal" }, "baton: baton tui needs a terminal.");
  }
  const root = requireRoot(ctx);
  const store = new CardStore(db, root, ctx.now);
  store.refresh(ctx);
  let state = withVerbs(initialState(basename(root), store.inbox()), topVerbs(db, root, MAX_VERBS));
  let closed = false;
  let activeTest: { controller: AbortController; done: Promise<void> } | undefined;

  const screen = io ?? terminalIo();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const paint = () => {
    timer = undefined;
    screen.draw(render(state, screen.size()));
  };
  const schedule = () => {
    timer ??= setTimeout(paint, FRAME_MS);
  };
  const reloadVerbs = () => {
    state = withVerbs(state, topVerbs(db, root, MAX_VERBS));
  };
  // Not awaited by the key loop: keys and gates keep working while the command runs.
  const startTest = (argv: string[], label: string) => {
    state = { ...state, testing: true, notice: `running ${label}…` };
    const finish = (notice: string) => {
      activeTest = undefined;
      if (closed) return;
      state = { ...state, testing: false, notice };
      try {
        store.refresh(ctx);
        state = withCards(state, store.inbox());
        reloadVerbs();
      } catch (error) {
        state = { ...state, notice: `baton: ${errorText(error)}` };
      }
      schedule();
    };
    // The child gets no stdin: in raw mode it would read the person's keys.
    const controller = new AbortController();
    const done = runTest(ctx, db, argv, true, "ignore", controller.signal).then(
      (outcome) => finish(outcome.text.split("\n")[0] ?? ""),
      (error) => finish(error instanceof Error ? error.message : String(error)),
    );
    activeTest = { controller, done };
  };
  const stopResize = screen.onResize(schedule);
  const sessions = new LiveSessions({
    ctx,
    db,
    root,
    store,
    open,
    onInput: (sessionKey, input) => {
      state = withCards(withTurn(state, sessionKey, input), store.inbox());
      if (input.type === "session-started") reloadVerbs();
      schedule();
    },
    onNotice: (notice) => {
      state = { ...state, notice };
      schedule();
    },
  });
  const stopCards = store.onChange(() => {
    state = withCards(state, store.inbox());
    reloadVerbs();
    schedule();
  });
  let shutdown: Promise<void> | undefined;
  const closeChildren = () => {
    if (!shutdown) {
      activeTest?.controller.abort();
      shutdown = Promise.all([activeTest?.done, sessions.closeAll()]).then(() => undefined);
    }
    return shutdown;
  };
  const runEffect = async (effect: Exclude<Effect, { type: "quit" }>) => {
    if (effect.type === "done") store.done(effect.key);
    else if (effect.type === "refresh") store.refresh(ctx);
    else if (effect.type === "start") {
      const { type: _type, driver, ...what } = effect;
      if ("handoff" in what) void sessions.start(driver, what).then(reloadVerbs);
      else {
        const { resume, ...prompt } = what;
        void sessions.start(driver, prompt, resume).then(reloadVerbs);
      }
    } else if (effect.type === "test") startTest(effect.argv, `test: ${effect.argv.join(" ")}`);
    else await sessions.answer(effect.sessionKey, effect.gateId, effect.decision);
  };
  // A hangup or kill must still interrupt and close each child, not only restore the terminal:
  // a Codex child runs in its own process group, so the signal does not reach it.
  let stopping = false;
  const signals = { SIGTERM: 15, SIGHUP: 1 } as const;
  const onSignal = Object.fromEntries(
    Object.entries(signals).map(([name, number]) => [
      name,
      () => {
        if (stopping) return;
        stopping = true;
        closed = true;
        const done = () => {
          screen.close();
          exit(128 + number);
        };
        const backstop = setTimeout(done, SIGNAL_CLOSE_MS);
        const finish = () => {
          clearTimeout(backstop);
          done();
        };
        void closeChildren().then(finish, finish);
      },
    ]),
  );
  for (const [name, listener] of Object.entries(onSignal)) process.on(name, listener);
  try {
    paint();
    for await (const key of screen.keys()) {
      // During signal shutdown a key could start a session that the shutdown never closes.
      if (stopping) continue;
      const step = reduce(state, key);
      // Set before the effects run: they report through the same state, and a later write of
      // step.state would drop a notice or a turn event they produced.
      state = step.state;
      let quit = false;
      for (const effect of step.effects) {
        if (effect.type === "quit") {
          quit = true;
          continue;
        }
        // One failed action is the person's to see, not a reason to end every live session.
        try {
          await runEffect(effect);
        } catch (error) {
          state = { ...state, notice: `baton: ${errorText(error)}` };
        }
      }
      state = withCards(state, store.inbox());
      if (quit) break;
      schedule();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return invalid({ ok: false, error: message }, `baton: ${message}`);
  } finally {
    closed = true;
    try {
      await closeChildren();
    } finally {
      // Kept until the sessions are closed: a hangup during a slow close must still close them.
      for (const [name, listener] of Object.entries(onSignal)) process.off(name, listener);
      stopCards();
      if (timer) clearTimeout(timer);
      stopResize();
      screen.close();
    }
  }
  return ok({ cards: state.cards.length }, "");
}
