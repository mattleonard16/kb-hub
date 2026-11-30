import type { AgentEvent, ApprovalKind, TokenUsage, Vendor } from "../drivers/types.ts";

/** The person's answer is not a vendor event, so the caller feeds it in. */
export type TurnInput = AgentEvent | { type: "gate-answered"; id: string; decision: string };

export type CommandRow = { command: string; running: boolean; exitCode?: number };

export type OpenGate = {
  id: string;
  kind: ApprovalKind;
  summary: string;
  options: unknown[];
  confirm?: boolean;
};

export type TurnSnapshot = {
  vendor?: Vendor;
  sessionId?: string;
  model?: string;
  turnId?: string;
  /** "idle", "running", "waiting" while a gate is open, then the status of turn-completed. */
  status: string;
  /** The last MAX_COMMANDS rows. */
  commands: CommandRow[];
  /** Every command start, plus every finish with no matching start. */
  commandCount: number;
  /** Unique paths in first-seen order, at most MAX_FILES. */
  files: string[];
  /** Counts each path that is not in files. Past MAX_FILES a repeated path counts again, so it is approximate there. */
  fileCount: number;
  lastMessage: string;
  messageCount: number;
  /** Open gates in request order: a session can wait on several at once. At most MAX_GATES. */
  gates: OpenGate[];
  /** The last MAX_ERRORS messages. */
  errors: string[];
  usage?: TokenUsage;
};

/** The stored input is clipped like the snapshot, and the vendor's raw request is dropped. */
export type TurnDelta = { seq: number; input: TurnInput };

/** snapshot is the state at seq === base; deltas are base+1..seq. */
export type Turn = { base: number; seq: number; snapshot: TurnSnapshot; deltas: TurnDelta[] };

export const MAX_DELTAS = 500;
export const MAX_COMMANDS = 100;
export const MAX_FILES = 500;
export const MAX_MESSAGE = 4000;
export const MAX_COMMAND = 2000;
export const MAX_SUMMARY = 4000;
export const MAX_ERRORS = 20;
export const MAX_ERROR = 500;
export const MAX_PATH = 1000;
export const MAX_GATES = 32;

const clip = (text: string, max: number): string => (text.length > max ? text.slice(0, max) : text);

export function emptySnapshot(): TurnSnapshot {
  return {
    status: "idle",
    commands: [],
    commandCount: 0,
    files: [],
    fileCount: 0,
    lastMessage: "",
    messageCount: 0,
    gates: [],
    errors: [],
  };
}

export function emptyTurn(): Turn {
  return { base: 0, seq: 0, snapshot: emptySnapshot(), deltas: [] };
}

function clipInput(input: TurnInput): TurnInput {
  switch (input.type) {
    case "agent-message":
      return { ...input, text: clip(input.text, MAX_MESSAGE) };
    case "command":
      return { ...input, command: clip(input.command, MAX_COMMAND) };
    case "file-change":
      return { ...input, paths: input.paths.slice(0, MAX_FILES).map((p) => clip(p, MAX_PATH)) };
    case "approval-requested":
      return { ...input, summary: clip(input.summary, MAX_SUMMARY), raw: null };
    case "error":
    case "notice":
      return { ...input, message: clip(input.message, MAX_ERROR) };
    default:
      return input;
  }
}

// Open gates are not per turn: one requested before turn-started still waits for its answer.
const perTurn = (): Omit<TurnSnapshot, "status" | "gates"> => {
  const {
    status: _status,
    gates: _gates,
    vendor: _v,
    sessionId: _s,
    model: _m,
    turnId: _t,
    ...fresh
  } = emptySnapshot();
  return fresh;
};

function applyCommand(
  snapshot: TurnSnapshot,
  input: Extract<TurnInput, { type: "command" }>,
): TurnSnapshot {
  const command = clip(input.command, MAX_COMMAND);
  if (!input.finished) {
    const row: CommandRow = { command, running: true };
    return {
      ...snapshot,
      commands: [...snapshot.commands, row].slice(-MAX_COMMANDS),
      commandCount: snapshot.commandCount + 1,
    };
  }
  const closed: CommandRow = {
    command,
    running: false,
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
  };
  const open = snapshot.commands.findLastIndex((row) => row.running && row.command === command);
  if (open < 0) {
    return {
      ...snapshot,
      commands: [...snapshot.commands, closed].slice(-MAX_COMMANDS),
      commandCount: snapshot.commandCount + 1,
    };
  }
  return { ...snapshot, commands: snapshot.commands.map((row, i) => (i === open ? closed : row)) };
}

function applyFiles(snapshot: TurnSnapshot, paths: string[]): TurnSnapshot {
  const files = [...snapshot.files];
  const seen = new Set(files);
  let fileCount = snapshot.fileCount;
  for (const path of paths.slice(0, MAX_FILES).map((p) => clip(p, MAX_PATH))) {
    if (seen.has(path)) continue;
    seen.add(path);
    fileCount++;
    if (files.length < MAX_FILES) files.push(path);
  }
  return { ...snapshot, files, fileCount };
}

function closeGate(snapshot: TurnSnapshot, id: string): TurnSnapshot {
  if (!snapshot.gates.some((gate) => gate.id === id)) return snapshot;
  const gates = snapshot.gates.filter((gate) => gate.id !== id);
  const status = snapshot.status === "waiting" && gates.length === 0 ? "running" : snapshot.status;
  return { ...snapshot, gates, status };
}

/** One step of the fold. */
export function apply(snapshot: TurnSnapshot, input: TurnInput): TurnSnapshot {
  switch (input.type) {
    case "session-started":
      return {
        ...snapshot,
        vendor: input.vendor,
        sessionId: input.sessionId,
        ...(input.model === undefined ? {} : { model: input.model }),
      };
    case "turn-started":
      return { ...snapshot, ...perTurn(), turnId: input.turnId, status: "running" };
    case "agent-message":
      return {
        ...snapshot,
        lastMessage: clip(input.text, MAX_MESSAGE),
        messageCount: snapshot.messageCount + 1,
      };
    case "command":
      return applyCommand(snapshot, input);
    case "file-change":
      return applyFiles(snapshot, input.paths);
    case "approval-requested": {
      const others = snapshot.gates.filter((gate) => gate.id !== input.id);
      // Past the cap the new gate is left out, never an old one: a card whose gate fell out of
      // the snapshot could not be answered. The session cancels the turn instead.
      if (others.length >= MAX_GATES) return { ...snapshot, status: "waiting" };
      const gate: OpenGate = {
        id: input.id,
        kind: input.kind,
        summary: clip(input.summary, MAX_SUMMARY),
        options: input.options,
        ...(input.confirm === undefined ? {} : { confirm: input.confirm }),
      };
      return { ...snapshot, status: "waiting", gates: [...others, gate] };
    }
    case "approval-resolved":
    case "gate-answered":
      return closeGate(snapshot, input.id);
    case "turn-completed": {
      const { usage: _usage, ...rest } = snapshot;
      return {
        ...rest,
        gates: [],
        status: input.status,
        ...(input.usage ? { usage: input.usage } : {}),
      };
    }
    case "error":
      return {
        ...snapshot,
        errors: [...snapshot.errors, clip(input.message, MAX_ERROR)].slice(-MAX_ERRORS),
      };
    default:
      return snapshot;
  }
}

// A Turn is never mutated, so its view can be kept: render and the reducer ask for it several
// times per frame, and a fold of 500 deltas is not free.
const views = new WeakMap<Turn, TurnSnapshot>();

export function view(turn: Turn): TurnSnapshot {
  const cached = views.get(turn);
  if (cached) return cached;
  const state = turn.deltas.reduce((s, delta) => apply(s, delta.input), turn.snapshot);
  views.set(turn, state);
  return state;
}

/** Appends a delta. At MAX_DELTAS the deltas fold into a new snapshot, so memory stays bounded. */
export function compile(turn: Turn, input: TurnInput): Turn {
  const seq = turn.seq + 1;
  const next: Turn = {
    ...turn,
    seq,
    deltas: [...turn.deltas, { seq, input: clipInput(input) }],
  };
  return next.deltas.length >= MAX_DELTAS
    ? { base: seq, seq, snapshot: view(next), deltas: [] }
    : next;
}

/** Catch-up for a reader that has seen everything up to seq. */
export function since(
  turn: Turn,
  seq: number,
): { snapshot?: TurnSnapshot; base: number; deltas: TurnDelta[] } {
  if (seq >= turn.base) {
    return { base: turn.base, deltas: turn.deltas.filter((d) => d.seq > seq) };
  }
  return { snapshot: turn.snapshot, base: turn.base, deltas: turn.deltas };
}
