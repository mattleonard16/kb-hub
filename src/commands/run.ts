import { ClaudeSession } from "../drivers/claude.ts";
import { CodexSession } from "../drivers/codex.ts";
import type { AgentEvent, AgentSession } from "../drivers/types.ts";
import { ensureRun, type Ledger } from "../ledger/db.ts";
import { type Ctx, invalid, isPerson, type Outcome, ok, UsageError } from "../lib/context.ts";
import { isHandoffId, loadPacket, untrustedReason } from "../packet/store.ts";
import { requireRoot } from "./root.ts";

export type Driver = "codex" | "claude";

export type RunArgs = {
  words: string[];
  /** Default "codex". */
  driver?: Driver | undefined;
  resume?: string | undefined;
  handoff?: string | undefined;
  json: boolean;
};

export type SessionStart = {
  cwd: string;
  env: Record<string, string>;
  resume?: string | undefined;
};

/**
 * `keys()` resolves with one key press, or undefined when no more keys will come. It stops
 * waiting when the signal aborts. `open` replaces the real drivers in tests.
 */
export type RunIo = {
  out: (line: string) => void;
  keys: (signal?: AbortSignal) => Promise<string | undefined>;
  open?: (driver: Driver, start: SessionStart) => AgentSession;
};

const KEYS: [key: string, decision: string, label: string][] = [
  ["a", "accept", "approve"],
  ["s", "acceptForSession", "approve for session"],
  ["d", "decline", "deny"],
  ["c", "cancel", "cancel turn"],
];
const CHOICES: Record<string, string> = Object.fromEntries(KEYS.map(([k, d]) => [k, d]));
const menuFor = (options: unknown[]) =>
  `  ${KEYS.filter(([, d]) => options.includes(d))
    .map(([k, , label]) => `[${k}] ${label}`)
    .join("  ")}`;
const SENT: Record<string, string> = {
  accept: "approved",
  acceptForSession: "approved for this session",
  decline: "denied",
  cancel: "turn cancelled",
};
// The lines kept for --json. A long turn must not grow them without end.
const MAX_LINES = 2000;
// Control characters, newlines, Unicode format characters (bidi overrides, zero-width) and
// line separators can hide or reorder part of a command the person approves, so a gate shows
// each of them escaped, on one line.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
const HIDDEN = /[\x00-\x1f\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/gu;
const visible = (text: string) =>
  text.replace(HIDDEN, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    const hex = code.toString(16).toUpperCase();
    return code <= 0xff
      ? `\\x${hex.toLowerCase().padStart(2, "0")}`
      : `<U+${hex.padStart(4, "0")}>`;
  });
// The driver reports a dead child as an error event and never sends turn-completed after it.
const CHILD_EXITED = /exited unexpectedly/;

function startCommand(ctx: Ctx): { binary?: string; args?: string[] } {
  const parts = ctx.env.BATON_CODEX_CMD?.split(" ").filter(Boolean);
  return parts?.length ? { binary: parts[0] as string, args: parts.slice(1) } : {};
}

export function parseDriver(value: string | undefined): Driver {
  if (value === undefined || value === "codex") return "codex";
  if (value === "claude") return "claude";
  throw new UsageError("--driver must be claude or codex");
}

/** The real driver for a run, or why it cannot start. */
function openDriver(ctx: Ctx, driver: Driver, start: SessionStart): AgentSession | string {
  if (driver === "codex")
    return new CodexSession({ ...start, resumeThreadId: start.resume, ...startCommand(ctx) });
  const executable = Bun.which("claude", { PATH: ctx.env.PATH ?? "" });
  if (!executable)
    return "cannot find claude on PATH. Install Claude Code and sign in with claude.";
  return new ClaudeSession({ ...start, executable, resumeSessionId: start.resume });
}

function promptFor(root: string, db: Ledger, args: RunArgs): string | Outcome {
  const text = args.words.join(" ").trim();
  if (args.handoff) {
    if (text) throw new UsageError("give a prompt or --handoff, not both");
    const id = args.handoff;
    if (!isHandoffId(id)) throw new UsageError("expected a handoff id like h-1");
    if (!loadPacket(root, id)) return invalid({ ok: false }, `baton: no packet ${id}`);
    const untrusted = untrustedReason(db, root, id);
    if (untrusted) return invalid({ ok: false, untrusted: true }, `baton: refused. ${untrusted}`);
    return `Read .baton/handoffs/${id}.md and continue.`;
  }
  if (!text)
    throw new UsageError(
      "usage: baton run [--driver claude|codex] [--resume <session id>] [--handoff h-N] [prompt...]",
    );
  return text;
}

function describe(event: AgentEvent): string[] {
  switch (event.type) {
    case "session-started":
      return [`● ${event.vendor} ${event.sessionId.slice(0, 8)} ${event.model ?? "model unknown"}`];
    case "command":
      if (!event.finished) return [`  $ ${event.command}`];
      return [event.exitCode === 0 ? "  ✓ exit 0" : `  ✗ exit ${event.exitCode ?? "?"}`];
    case "file-change":
      return [`  ~ ${event.paths.join(", ")}`];
    case "agent-message":
      return event.text.split("\n").map((l) => `  ${l}`);
    case "error":
      return [`  ! ${event.message}`];
    case "turn-completed": {
      const tokens = event.usage ? `, ${event.usage.totalTokens} tokens` : "";
      return [`■ ${event.status}${tokens}`];
    }
    default:
      return [];
  }
}

/** Reads one keypress from the terminal in raw mode and restores the terminal after. */
async function terminalKey(signal?: AbortSignal): Promise<string | undefined> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return undefined;
  stdin.setRawMode(true);
  stdin.resume();
  try {
    const chunk = await new Promise<Buffer | undefined>((resolve) => {
      const finish = (value: Buffer | undefined) => {
        stdin.off("data", finish);
        stdin.off("end", onEnd);
        signal?.removeEventListener("abort", onEnd);
        resolve(value);
      };
      const onEnd = () => finish(undefined);
      stdin.on("data", finish);
      stdin.on("end", onEnd);
      signal?.addEventListener("abort", onEnd);
    });
    const key = chunk?.toString();
    return key === undefined || key === "\x03" || key === "\x04" ? undefined : key;
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
  }
}

class EventQueue {
  private items: AgentEvent[] = [];
  private wake: (() => void) | undefined;
  push(event: AgentEvent): void {
    this.items.push(event);
    this.wake?.();
  }
  async next(): Promise<AgentEvent> {
    while (this.items.length === 0) await new Promise<void>((r) => (this.wake = r));
    return this.items.shift() as AgentEvent;
  }
}

type Gate = Extract<AgentEvent, { type: "approval-requested" }>;
type GateResult = "answered" | "unsupported" | "no-key" | { withdrawn: string };

/** Remembers which gates the server withdrew, and wakes a person's wait for a key. */
class Withdrawals {
  private readonly reasons = new Map<string, string>();
  private readonly waiters = new Map<string, (reason: string) => void>();

  record(event: AgentEvent): void {
    if (event.type !== "approval-resolved") return;
    this.reasons.set(event.id, event.reason);
    this.waiters.get(event.id)?.(event.reason);
    this.waiters.delete(event.id);
  }

  reason(id: string): string | undefined {
    return this.reasons.get(id);
  }

  wait(id: string): Promise<{ withdrawn: string }> {
    return new Promise((resolve) => {
      this.waiters.set(id, (withdrawn) => resolve({ withdrawn }));
    });
  }
}

async function handleGate(
  session: AgentSession,
  gate: Gate,
  io: RunIo,
  say: (l: string) => void,
  withdrawals: Withdrawals,
): Promise<GateResult> {
  if (gate.kind === "other" || gate.options.length === 0) {
    say("  this request type is not supported yet; the turn is cancelled");
    await session.interrupt();
    return "unsupported";
  }
  const nextKey = async () => {
    const stopWaiting = new AbortController();
    try {
      return await Promise.race([io.keys(stopWaiting.signal), withdrawals.wait(gate.id)]);
    } finally {
      stopWaiting.abort();
    }
  };
  for (;;) {
    const early = withdrawals.reason(gate.id);
    if (early !== undefined) return { withdrawn: early };
    say(menuFor(gate.options));
    const key = await nextKey();
    if (typeof key === "object") return key;
    if (key === undefined) return "no-key";
    const decision = CHOICES[key];
    if (decision === undefined || !gate.options.includes(decision)) continue;
    if (gate.confirm && decision.startsWith("accept")) {
      say(`  this one needs a second key: press ${key} again to approve`);
      const again = await nextKey();
      if (typeof again === "object") return again;
      if (again === undefined) return "no-key";
      if (again !== key) continue;
    }
    try {
      await session.answerApproval(gate.id, decision);
      say(`  → ${SENT[decision] ?? decision}`);
    } catch (error) {
      const reason = withdrawals.reason(gate.id);
      if (reason === undefined) throw error;
      return { withdrawn: reason };
    }
    return "answered";
  }
}

/**
 * `baton run`: one Codex or Claude Code turn the person starts and watches. Every approval
 * waits for a key from the person; with no key the gate is left unanswered and the turn is
 * interrupted.
 */
export async function runAgent(ctx: Ctx, db: Ledger, args: RunArgs, io?: RunIo): Promise<Outcome> {
  if (!isPerson(ctx)) {
    return invalid(
      { ok: false, reason: ctx.identity.agent ? "agent-session" : "no-terminal" },
      "baton: an agent session starts only on the person's action in their own terminal.",
    );
  }
  const root = requireRoot(ctx);
  const prompt = promptFor(root, db, args);
  if (typeof prompt !== "string") return prompt;

  const lines: string[] = [];
  const live = io?.out ?? ((l: string) => console.log(l));
  const say = (line: string) => {
    lines.push(line);
    if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
    if (!args.json) live(line);
  };
  const keys = args.json ? async () => undefined : (io?.keys ?? terminalKey);

  const driver = args.driver ?? "codex";
  const start = { cwd: root, env: definedEnv(ctx), resume: args.resume };
  const session = io?.open ? io.open(driver, start) : openDriver(ctx, driver, start);
  if (typeof session === "string")
    return invalid({ ok: false, error: session }, `baton: ${session}`);
  const queue = new EventQueue();
  const withdrawals = new Withdrawals();
  session.onEvent((e) => {
    withdrawals.record(e);
    queue.push(e);
  });
  const onSigint = () => void session.interrupt().catch(() => undefined);
  process.on("SIGINT", onSigint);
  const summary: { session?: string; model?: string; status?: string; usage?: unknown } = {};
  let failed: string | undefined;
  try {
    await session.start();
    await session.send(prompt);
    for (;;) {
      const event = await queue.next();
      if (event.type === "approval-requested") {
        say(`▲ GATE ${event.kind}: ${visible(event.summary)}`);
        const result = await handleGate(session, event, { out: say, keys }, say, withdrawals);
        if (typeof result === "object") {
          say(`  gate withdrawn: ${result.withdrawn}`);
          continue;
        }
        if (result === "no-key") {
          failed = "left at a gate: no key was given, so the request was not answered";
          await session.interrupt().catch(() => undefined);
          break;
        }
        if (result === "unsupported")
          failed = "the turn was cancelled at a request Baton cannot answer";
        continue;
      }
      for (const l of describe(event)) say(l);
      if (event.type === "session-started") {
        summary.session = event.sessionId;
        summary.model = event.model;
        ensureRun(
          db,
          {
            vendor: event.vendor === "claude" ? "claude-code" : "codex",
            model: event.model ?? "unknown",
            session_id: event.sessionId,
            cli_version: null,
            agent: true,
          },
          "baton-run",
          ctx.now(),
        );
      } else if (event.type === "error") {
        failed ??= event.message;
        if (CHILD_EXITED.test(event.message)) break;
      } else if (event.type === "turn-completed") {
        summary.status = event.status;
        summary.usage = event.usage;
        const flag = driver === "claude" ? "--driver claude " : "";
        say(`  resume: baton run ${flag}--resume ${summary.session} <prompt>`);
        break;
      }
    }
  } catch (error) {
    failed = error instanceof Error ? error.message : String(error);
  } finally {
    process.off("SIGINT", onSigint);
    await session.close();
  }
  const data = { ...summary, events: lines };
  if (failed === undefined && summary.status === "completed") return ok(data, "");
  const reason = failed ?? `turn ${summary.status ?? "did not complete"}`;
  return invalid({ ...data, ok: false, error: reason }, `baton: ${reason}`);
}

function definedEnv(ctx: Ctx): Record<string, string> {
  return Object.fromEntries(
    Object.entries(ctx.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
}
