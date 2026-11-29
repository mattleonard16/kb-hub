import { basename } from "node:path";
import { CardStore } from "../cards/store.ts";
import type { Ledger } from "../ledger/db.ts";
import { type Ctx, invalid, isPerson, type Outcome, ok } from "../lib/context.ts";
import { initialState, reduce, withCards } from "../tui/app.ts";
import { render } from "../tui/render.ts";
import { type TuiIo, terminalIo } from "../tui/screen.ts";
import { requireRoot } from "./root.ts";

const FRAME_MS = 16;

/**
 * `baton tui`: the inbox in a two-pane terminal. It starts no agent and answers no gate; it
 * shows the cards and marks persisted ones done on the person's key.
 */
export async function runTui(ctx: Ctx, db: Ledger, io?: TuiIo): Promise<Outcome> {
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
  let state = initialState(basename(root), store.inbox());

  const screen = io ?? terminalIo();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const paint = () => {
    timer = undefined;
    screen.draw(render(state, screen.size()));
  };
  const schedule = () => {
    timer ??= setTimeout(paint, FRAME_MS);
  };
  const stopResize = screen.onResize(schedule);
  try {
    paint();
    for await (const key of screen.keys()) {
      const step = reduce(state, key);
      let quit = false;
      for (const effect of step.effects) {
        if (effect.type === "quit") quit = true;
        else if (effect.type === "done") store.done(effect.key);
        else store.refresh(ctx);
      }
      state = withCards(step.state, store.inbox());
      if (quit) break;
      schedule();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return invalid({ ok: false, error: message }, `baton: ${message}`);
  } finally {
    if (timer) clearTimeout(timer);
    stopResize();
    screen.close();
  }
  return ok({ cards: state.cards.length }, "");
}
