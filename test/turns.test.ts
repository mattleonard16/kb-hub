import { describe, expect, test } from "bun:test";
import type { AgentEvent } from "../src/drivers/types";
import {
  apply,
  compile,
  emptySnapshot,
  emptyTurn,
  MAX_COMMANDS,
  MAX_DELTAS,
  MAX_ERROR,
  MAX_FILES,
  MAX_GATES,
  MAX_MESSAGE,
  since,
  type Turn,
  type TurnInput,
  type TurnSnapshot,
  view,
} from "../src/turns/compile";
import { longTurn, recordClaudeTurn, recordCodexTurn } from "./turn-fixtures";

const fold = (inputs: TurnInput[]): TurnSnapshot => inputs.reduce(apply, emptySnapshot());
const compileAll = (inputs: TurnInput[]): Turn => inputs.reduce(compile, emptyTurn());

const gate = (id: string): AgentEvent => ({
  type: "approval-requested",
  id,
  kind: "command",
  summary: "ls",
  options: ["accept", "decline"],
  raw: { secret: "dropped" },
});
const started: AgentEvent = { type: "turn-started", turnId: "t1" };

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("turn compiler: recorded turns", () => {
  test("a Claude Code turn compiles to its final snapshot", async () => {
    const turn = compileAll(await recordClaudeTurn());
    expect(view(turn)).toEqual({
      vendor: "claude",
      sessionId: "sess-1",
      model: "fake-claude",
      turnId: expect.any(String),
      status: "completed",
      commands: [{ command: "ls -la", running: false, exitCode: 0 }],
      commandCount: 1,
      files: [],
      fileCount: 0,
      lastMessage: "done",
      messageCount: 1,
      gates: [],
      errors: [],
      usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
    });
  });

  test("a Codex turn compiles to its final snapshot", async () => {
    const turn = compileAll(await recordCodexTurn());
    expect(view(turn)).toEqual({
      vendor: "codex",
      sessionId: "thread-1",
      model: "fake-model",
      turnId: "turn-1",
      status: "completed",
      commands: [{ command: "ls -la", running: false, exitCode: 0 }],
      commandCount: 1,
      files: ["a.txt"],
      fileCount: 1,
      lastMessage: "working",
      messageCount: 1,
      gates: [],
      errors: [],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
  });
});

describe("turn compiler: gates", () => {
  test("a gate opens as waiting and the person's answer closes it", () => {
    const open = fold([started, gate("g1")]);
    expect(open.status).toBe("waiting");
    expect(open.gates).toMatchObject([{ id: "g1", summary: "ls" }]);
    const closed = apply(open, { type: "gate-answered", id: "g1", decision: "accept" });
    expect(closed.status).toBe("running");
    expect(closed.gates).toEqual([]);
  });

  test("two gates stay open by id, and the turn waits until both close", () => {
    const both = fold([started, gate("g1"), gate("g2")]);
    expect(both.gates.map((g) => g.id)).toEqual(["g1", "g2"]);
    const one = apply(both, { type: "gate-answered", id: "g2", decision: "accept" });
    expect(one.gates.map((g) => g.id)).toEqual(["g1"]);
    expect(one.status).toBe("waiting");
    const none = apply(one, { type: "approval-resolved", id: "g1", reason: "gone" });
    expect(none.gates).toEqual([]);
    expect(none.status).toBe("running");
  });

  test("a gate requested before turn-started stays open", () => {
    const open = fold([gate("g1"), started]);
    expect(open.gates.map((g) => g.id)).toEqual(["g1"]);
  });

  test("past MAX_GATES a new gate is left out and every older gate stays", () => {
    const gates = Array.from({ length: MAX_GATES + 1 }, (_, i) => gate(`g${i}`));
    const s = fold([started, ...gates]);
    expect(s.gates).toHaveLength(MAX_GATES);
    expect(s.gates[0]?.id).toBe("g0");
    expect(s.gates.some((g) => g.id === `g${MAX_GATES}`)).toBe(false);
  });

  test("a withdrawn request closes the gate", () => {
    const closed = fold([
      started,
      gate("g1"),
      { type: "approval-resolved", id: "g1", reason: "gone" },
    ]);
    expect(closed.status).toBe("running");
    expect(closed.gates).toEqual([]);
  });

  test("an answer or resolution for a different id leaves the gate open", () => {
    const open = fold([started, gate("g1")]);
    expect(apply(open, { type: "gate-answered", id: "g2", decision: "accept" })).toEqual(open);
    expect(apply(open, { type: "approval-resolved", id: "g2", reason: "x" })).toEqual(open);
  });

  test("a gate never keeps the raw vendor request", () => {
    const delta = compileAll([gate("g1")]).deltas[0]?.input;
    expect(delta).toMatchObject({ type: "approval-requested", raw: null });
  });
});

describe("turn compiler: fold rules", () => {
  test("turn-started resets per-turn fields and keeps the session fields", () => {
    const before = fold([
      { type: "session-started", vendor: "codex", sessionId: "s", model: "m" },
      started,
      { type: "command", command: "ls", finished: false },
      { type: "file-change", paths: ["a"] },
      { type: "agent-message", text: "hi" },
      { type: "error", message: "bad" },
      gate("g1"),
      { type: "turn-completed", turnId: "t1", status: "completed" },
    ]);
    const after = apply(before, { type: "turn-started", turnId: "t2" });
    expect(after).toEqual({
      ...emptySnapshot(),
      vendor: "codex",
      sessionId: "s",
      model: "m",
      turnId: "t2",
      status: "running",
    });
  });

  test("a finish closes the last running row with the same command", () => {
    const state = fold([
      { type: "command", command: "make", finished: false },
      { type: "command", command: "make", finished: false },
      { type: "command", command: "make", finished: true, exitCode: 2 },
    ]);
    expect(state.commands).toEqual([
      { command: "make", running: true },
      { command: "make", running: false, exitCode: 2 },
    ]);
    expect(state.commandCount).toBe(2);
  });

  test("a finish with no matching start is added closed and counted", () => {
    const state = fold([
      { type: "command", command: "ls", finished: false },
      { type: "command", command: "make", finished: true, exitCode: 1 },
    ]);
    expect(state.commands).toEqual([
      { command: "ls", running: true },
      { command: "make", running: false, exitCode: 1 },
    ]);
    expect(state.commandCount).toBe(2);
  });

  test("repeated paths are listed once, in first-seen order", () => {
    const state = fold([
      { type: "file-change", paths: ["b", "a"] },
      { type: "file-change", paths: ["a", "c"] },
    ]);
    expect(state.files).toEqual(["b", "a", "c"]);
    expect(state.fileCount).toBe(3);
  });

  test("only the last 20 errors are kept, each clipped", () => {
    const inputs: TurnInput[] = Array.from({ length: 25 }, (_, i) => ({
      type: "error",
      message: i === 24 ? "y".repeat(MAX_ERROR + 50) : `e${i}`,
    }));
    const { errors } = fold(inputs);
    expect(errors).toHaveLength(20);
    expect(errors[0]).toBe("e5");
    expect(errors.at(-1)).toHaveLength(MAX_ERROR);
  });
});

describe("turn compiler: bounded memory", () => {
  test("a long turn stays inside every cap and still equals the plain fold", () => {
    const inputs = longTurn(5000);
    const turn = compileAll(inputs);
    const state = view(turn);
    expect(turn.deltas.length).toBeLessThan(MAX_DELTAS);
    expect(state.commands.length).toBeLessThanOrEqual(MAX_COMMANDS);
    expect(state.files.length).toBeLessThanOrEqual(MAX_FILES);
    expect(state.lastMessage.length).toBeLessThanOrEqual(MAX_MESSAGE);
    for (const delta of turn.deltas) {
      if (delta.input.type === "agent-message")
        expect(delta.input.text.length).toBeLessThanOrEqual(MAX_MESSAGE);
    }
    expect(state.commandCount).toBeGreaterThan(MAX_COMMANDS);
    expect(state.fileCount).toBeGreaterThan(MAX_FILES);
    expect(turn.seq).toBe(inputs.length);
    expect(state).toEqual(fold(inputs));
  });
});

describe("turn compiler: since", () => {
  const turn = compileAll(longTurn(1200));

  test("a reader behind the base gets the snapshot and every delta", () => {
    expect(turn.base).toBeGreaterThan(0);
    const catchUp = since(turn, 0);
    expect(catchUp.snapshot).toEqual(turn.snapshot);
    expect(catchUp.deltas).toEqual(turn.deltas);
    const rebuilt = catchUp.deltas.reduce(
      (s, d) => apply(s, d.input),
      catchUp.snapshot ?? fold([]),
    );
    expect(rebuilt).toEqual(view(turn));
  });

  test("a reader at or past the base gets only newer deltas", () => {
    const seen = turn.base + 3;
    const catchUp = since(turn, seen);
    expect(catchUp.snapshot).toBeUndefined();
    expect(catchUp.deltas.map((d) => d.seq)).toEqual(
      turn.deltas.map((d) => d.seq).filter((s) => s > seen),
    );
    const mine = compileAll(longTurn(1200).slice(0, seen));
    const rebuilt = catchUp.deltas.reduce((s, d) => apply(s, d.input), view(mine));
    expect(rebuilt).toEqual(view(turn));
  });
});

describe("turn compiler: purity", () => {
  test("apply and compile do not change their input", () => {
    const turn = deepFreeze(
      compileAll([started, gate("g1"), { type: "file-change", paths: ["a"] }]),
    );
    const copy = structuredClone(turn);
    const input: TurnInput = { type: "command", command: "ls", finished: false };
    expect(() => compile(turn, input)).not.toThrow();
    expect(() => apply(turn.snapshot, input)).not.toThrow();
    expect(() =>
      apply(turn.snapshot, { type: "gate-answered", id: "g1", decision: "a" }),
    ).not.toThrow();
    expect(turn).toEqual(copy);
  });
});
