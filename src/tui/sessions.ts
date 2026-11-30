import type { CardStore } from "../cards/store.ts";
import type { AgentEvent, AgentSession } from "../drivers/types.ts";
import { ensureRun, type Ledger } from "../ledger/db.ts";
import type { Ctx } from "../lib/context.ts";
import { answerable, answerLine } from "../run/gates.ts";
import { type Driver, definedEnv, ledgerVendor, type SessionStart } from "../run/open.ts";
import { handoffPrompt } from "../run/prompt.ts";
import {
  compile,
  emptyTurn,
  MAX_GATES,
  type Turn,
  type TurnInput,
  view,
} from "../turns/compile.ts";
import { recordVerb } from "../verbs/store.ts";

export type Opener = (driver: Driver, start: SessionStart) => AgentSession | string;

export const MAX_LIVE = 4;

const MAX_TITLE_PROMPT = 80;
// The driver reports a dead child as an error event and never sends turn-completed after it.
const CHILD_EXITED = /exited unexpectedly/;

type Live = {
  key: string;
  driver: Driver;
  title: string;
  resume?: string;
  session: AgentSession;
  turn: Turn;
  runId: number | null;
  /** Why the vendor withdrew a gate, by gate id. */
  withdrawn: Map<string, string>;
  finished: boolean;
};

type Options = {
  ctx: Ctx;
  db: Ledger;
  root: string;
  store: CardStore;
  open: Opener;
  onInput: (sessionKey: string, input: TurnInput) => void;
  onNotice: (text: string) => void;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The agent sessions the person started in this terminal. A session opens only from start(),
 * which the person's Enter key calls; a gate is answered only from answer(), which the
 * person's key calls. Nothing here answers a gate on its own.
 */
export class LiveSessions {
  private readonly sessions = new Map<string, Live>();
  private counter = 0;

  constructor(private readonly o: Options) {}

  get count(): number {
    return this.sessions.size;
  }

  async start(
    driver: Driver,
    what: { prompt: string } | { handoff: string },
    resume?: string,
  ): Promise<void> {
    try {
      await this.startSession(driver, what, resume);
    } catch (error) {
      this.o.onNotice(message(error));
    }
  }

  async answer(sessionKey: string, gateId: string, decision: string): Promise<void> {
    const live = this.sessions.get(sessionKey);
    if (!live) {
      this.o.onNotice("could not answer: this session has ended");
      return;
    }
    try {
      await live.session.answerApproval(gateId, decision);
    } catch (error) {
      this.o.onNotice(`could not answer: ${live.withdrawn.get(gateId) ?? message(error)}`);
      return;
    }
    this.o.onInput(sessionKey, { type: "gate-answered", id: gateId, decision });
    this.o.store.closeGate(sessionKey, gateId);
    this.o.onNotice(answerLine(decision).trim());
  }

  async closeAll(): Promise<void> {
    for (const live of [...this.sessions.values()]) {
      // A session with no active turn rejects the interrupt; it only needs closing then.
      await live.session.interrupt().catch(() => undefined);
      await live.session.close();
      this.release(live);
    }
  }

  private async startSession(
    driver: Driver,
    what: { prompt: string } | { handoff: string },
    resume?: string,
  ): Promise<void> {
    const { ctx, db, root, store } = this.o;
    if (this.sessions.size >= MAX_LIVE) {
      this.o.onNotice(`baton: ${MAX_LIVE} sessions are live; wait for one to end`);
      return;
    }
    let prompt: string;
    let title: string;
    if ("handoff" in what) {
      const result = handoffPrompt(root, db, what.handoff);
      if ("error" in result) {
        this.o.onNotice(`baton: ${result.error}`);
        return;
      }
      prompt = result.prompt;
      title = `${driver}: handoff ${what.handoff}`;
    } else {
      prompt = what.prompt;
      title = resume
        ? `${driver}: resume ${resume.slice(0, 8)}`
        : `${driver}: ${prompt.split("\n")[0]?.slice(0, MAX_TITLE_PROMPT) ?? ""}`;
    }
    const session = this.o.open(driver, { cwd: root, env: definedEnv(ctx), resume });
    if (typeof session === "string") {
      this.o.onNotice(session);
      return;
    }
    this.counter++;
    const live: Live = {
      key: `s${this.counter}`,
      driver,
      title,
      ...(resume ? { resume } : {}),
      session,
      turn: emptyTurn(),
      runId: null,
      withdrawn: new Map(),
      finished: false,
    };
    this.sessions.set(live.key, live);
    store.openLive(live.key, title);
    session.onEvent((event) => this.handle(live, event));
    try {
      await session.start();
      await session.send(prompt);
    } catch (error) {
      this.o.onNotice(message(error));
      await session.close().catch(() => undefined);
      this.release(live);
    }
  }

  private release(live: Live): void {
    live.finished = true;
    this.sessions.delete(live.key);
    this.o.store.dropSession(live.key);
    this.o.store.closeLive(live.key);
  }

  private handle(live: Live, event: AgentEvent): void {
    if (live.finished) return;
    this.o.onInput(live.key, event);
    live.turn = compile(live.turn, event);
    try {
      this.apply(live, event);
    } catch (error) {
      this.o.onNotice(message(error));
    }
  }

  private apply(live: Live, event: AgentEvent): void {
    const { ctx, db, root, store } = this.o;
    switch (event.type) {
      case "session-started":
        live.runId = ensureRun(
          db,
          {
            vendor: ledgerVendor(event.vendor),
            model: event.model ?? "unknown",
            session_id: event.sessionId,
            cli_version: null,
            agent: true,
          },
          "baton-tui",
          ctx.now(),
        ).id;
        recordVerb(db, root, "run", live.driver, ctx.now());
        if (live.resume) recordVerb(db, root, "resume", `${live.driver} ${live.resume}`, ctx.now());
        return;
      case "approval-requested":
        if (!answerable(event)) {
          this.o.onNotice("this request type is not supported yet; the turn is cancelled");
          live.session
            .interrupt()
            .catch((error) => this.o.onNotice(`could not cancel: ${message(error)}`));
          return;
        }
        if (!view(live.turn).gates.some((gate) => gate.id === event.id)) {
          this.o.onNotice(`more than ${MAX_GATES} open gates; the turn is cancelled`);
          live.session
            .interrupt()
            .catch((error) => this.o.onNotice(`could not cancel: ${message(error)}`));
          return;
        }
        store.openGate(live.key, event, live.runId);
        return;
      case "approval-resolved":
        live.withdrawn.set(event.id, event.reason);
        store.closeGate(live.key, event.id);
        this.o.onNotice(`gate withdrawn: ${event.reason}`);
        return;
      case "turn-completed":
        this.finish(live, event.status);
        return;
      case "notice":
        this.o.onNotice(event.message);
        return;
      case "error":
        this.o.onNotice(event.message);
        if (CHILD_EXITED.test(event.message)) this.finish(live, "failed");
        return;
      default:
        return;
    }
  }

  private finish(live: Live, status: string): void {
    const snapshot = view(live.turn);
    if (snapshot.sessionId && snapshot.turnId) {
      this.o.store.putTurn({
        sessionKey: live.key,
        sessionId: snapshot.sessionId,
        turnId: snapshot.turnId,
        runId: live.runId,
        status,
        paths: snapshot.files,
        counts: {
          files: snapshot.fileCount,
          commands: snapshot.commandCount,
          tokens: snapshot.usage?.totalTokens ?? 0,
        },
        title: live.title,
      });
    }
    this.release(live);
    void live.session
      .close()
      .catch((error) => this.o.onNotice(`could not close: ${message(error)}`));
    this.o.store.refresh(this.o.ctx);
  }
}
