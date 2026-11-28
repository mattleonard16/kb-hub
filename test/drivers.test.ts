import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CodexOptions, CodexSession } from "../src/drivers/codex";
import type { AgentEvent } from "../src/drivers/types";

const FAKE = join(import.meta.dir, "fixtures", "fake-codex-app-server.ts");
const sessions: CodexSession[] = [];
const dirs: string[] = [];

function makeSession(mode: string, extra: Partial<CodexOptions> = {}, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "baton-driver-"));
  dirs.push(dir);
  const logPath = join(dir, "inbound.jsonl");
  const session = new CodexSession({
    cwd: dir,
    binary: process.execPath,
    args: [FAKE, mode],
    env: { FAKE_LOG: logPath, ...env },
    ...extra,
  });
  sessions.push(session);
  const events: AgentEvent[] = [];
  session.onEvent((event) => events.push(event));
  const inbound = () =>
    readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            id?: number;
            method?: string;
            params?: unknown;
            result?: unknown;
            error?: { message: string };
          },
      );
  return { session, events, inbound };
}

async function waitFor(check: () => boolean, what: string) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("codex driver", () => {
  test("thread/start and thread/resume send approvals to the person, not to Codex's reviewer", async () => {
    const fresh = makeSession("normal");
    await fresh.session.start();
    const resumed = makeSession("normal", { resumeThreadId: "thread-1" });
    await resumed.session.start();
    const params = (m: { method?: string; params?: unknown }[], method: string) =>
      m.find((x) => x.method === method)?.params;
    expect(params(fresh.inbound(), "thread/start")).toMatchObject({ approvalsReviewer: "user" });
    expect(params(resumed.inbound(), "thread/resume")).toMatchObject({
      threadId: "thread-1",
      approvalsReviewer: "user",
    });
  });

  test("resume asks Codex to leave out the thread's history, so a long thread fits", async () => {
    const { session, inbound } = makeSession("normal", { resumeThreadId: "thread-1" });
    await session.start();
    expect(inbound().find((m) => m.method === "thread/resume")?.params).toMatchObject({
      excludeTurns: true,
    });
  });

  test("start fails when Codex keeps approvals with its own reviewer", async () => {
    const { session, events } = makeSession("reviewer");
    await expect(session.start()).rejects.toThrow(/guardian_subagent/);
    expect(events.some((e) => e.type === "session-started")).toBe(false);
  });

  test("an approval that Codex's reviewer answers is reported as an error", async () => {
    const { session, events } = makeSession("autoreview");
    await session.start();
    await session.send("hello");
    await waitFor(() => events.some((e) => e.type === "turn-completed"), "turn-completed");
    expect(events).toContainEqual({
      type: "error",
      message: expect.stringMatching(/answered by Codex's own reviewer, not by you/),
    });
  });

  test("handshake sends initialize, then initialized, then thread/start", async () => {
    const { session, events, inbound } = makeSession("normal");
    await session.start();
    expect(inbound().map((m) => m.method)).toEqual(["initialize", "initialized", "thread/start"]);
    expect(events).toEqual([
      { type: "session-started", vendor: "codex", sessionId: "thread-1", model: "fake-model" },
    ]);
  });

  test("a turn yields the normalized events in order", async () => {
    const { session, events } = makeSession("normal");
    await session.start();
    await session.send("hello");
    await waitFor(() => events.some((e) => e.type === "approval-requested"), "approval");
    await session.answerApproval("900", "accept");
    await waitFor(() => events.some((e) => e.type === "turn-completed"), "turn-completed");
    expect(events.slice(1)).toEqual([
      { type: "turn-started", turnId: "turn-1" },
      { type: "agent-message", text: "working" },
      { type: "command", command: "ls -la", finished: false },
      expect.objectContaining({ type: "approval-requested", kind: "command", summary: "ls -la" }),
      { type: "command", command: "ls -la", finished: true, exitCode: 0 },
      { type: "file-change", paths: ["a.txt"] },
      {
        type: "turn-completed",
        turnId: "turn-1",
        status: "completed",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
    ]);
  });

  test("an approval request is surfaced and the answer reaches the peer unchanged", async () => {
    const { session, events, inbound } = makeSession("normal");
    await session.start();
    await session.send("hello");
    await waitFor(() => events.some((e) => e.type === "approval-requested"), "approval");
    const approval = events.find((e) => e.type === "approval-requested");
    expect(approval).toMatchObject({
      id: "900",
      options: ["accept", "acceptForSession", "decline", "cancel"],
    });
    await session.answerApproval("900", "acceptForSession");
    await waitFor(() => inbound().some((m) => m.id === 900), "answer");
    expect(inbound().find((m) => m.id === 900)?.result).toEqual({ decision: "acceptForSession" });
  });

  test("interrupt sends turn/interrupt for the active turn", async () => {
    const { session, events, inbound } = makeSession("normal");
    await session.start();
    await session.send("hello");
    await waitFor(() => events.some((e) => e.type === "approval-requested"), "approval");
    await session.interrupt();
    await waitFor(() => events.some((e) => e.type === "turn-completed"), "turn-completed");
    expect(inbound().filter((m) => m.method === "turn/interrupt")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "turn-completed", status: "interrupted" });
  });

  test("a malformed line becomes an error event", async () => {
    const { session, events } = makeSession("malformed");
    await session.start();
    await waitFor(() => events.some((e) => e.type === "error"), "error event");
    expect(events.find((e) => e.type === "error")).toMatchObject({
      message: expect.stringContaining("Malformed JSON line"),
    });
  });

  test("a request with no reply times out with a clear error", async () => {
    const { session } = makeSession("silent", { requestTimeoutMs: 150 });
    await expect(session.start()).rejects.toThrow('Request "initialize" timed out after 150ms');
  });

  test("close kills the child process", async () => {
    const { session } = makeSession("normal");
    await session.start();
    const pid = session.pid as number;
    expect(() => process.kill(pid, 0)).not.toThrow();
    await session.close();
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

const hasApproval = (events: AgentEvent[]) => events.some((e) => e.type === "approval-requested");

describe("codex driver approvals", () => {
  test("an approval is cleared when the turn completes", async () => {
    const { session, events } = makeSession("complete");
    await session.start();
    await session.send("hello");
    await waitFor(() => events.some((e) => e.type === "turn-completed"), "turn-completed");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "approval-resolved", id: "900" }),
    );
    await expect(session.answerApproval("900", "accept")).rejects.toThrow("No pending approval");
  });

  test("an approval is cleared when the server resolves the request", async () => {
    const { session, events } = makeSession("resolved");
    await session.start();
    await session.send("hello");
    await waitFor(() => events.some((e) => e.type === "approval-resolved"), "approval-resolved");
    await expect(session.answerApproval("900", "accept")).rejects.toThrow("No pending approval");
  });

  test("an answer after interrupt is refused", async () => {
    const { session, events } = makeSession("normal");
    await session.start();
    await session.send("hello");
    await waitFor(() => hasApproval(events), "approval");
    await session.interrupt();
    expect(events).toContainEqual(
      expect.objectContaining({ type: "approval-resolved", id: "900" }),
    );
    await expect(session.answerApproval("900", "accept")).rejects.toThrow("No pending approval");
  });

  test("an approval of kind other cannot be answered", async () => {
    const { session, events } = makeSession("other");
    await session.start();
    await session.send("hello");
    await waitFor(() => hasApproval(events), "approval");
    await expect(session.answerApproval("900", {})).rejects.toThrow("not supported yet");
  });

  test("an unsupported server request is refused with an error reply", async () => {
    const { session, events, inbound } = makeSession("unsupported");
    await session.start();
    await session.send("hello");
    await waitFor(() => inbound().some((m) => m.id === 901), "reply");
    expect(inbound().find((m) => m.id === 901)?.error?.message).toContain("does not handle");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "error", message: expect.stringContaining("Refused") }),
    );
  });
});

describe("codex driver lifecycle", () => {
  test("a throwing listener does not stop later events and the others hear about it", async () => {
    const { session, events } = makeSession("normal");
    session.onEvent(() => {
      throw new Error("listener boom");
    });
    await session.start();
    await session.send("hello");
    await waitFor(() => hasApproval(events), "approval");
    await session.answerApproval("900", "accept");
    await waitFor(() => events.some((e) => e.type === "turn-completed"), "turn-completed");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "error", message: expect.stringContaining("listener boom") }),
    );
  });

  test("a missing binary rejects start and names the binary", async () => {
    const session = new CodexSession({ cwd: tmpdir(), binary: "baton-no-such-binary" });
    await expect(session.start()).rejects.toThrow("baton-no-such-binary");
  });

  test("a request after close rejects at once", async () => {
    const { session } = makeSession("normal");
    await session.start();
    await session.close();
    const started = Date.now();
    await expect(session.send("late")).rejects.toThrow("closed");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("close is safe to call twice", async () => {
    const { session } = makeSession("normal");
    await session.start();
    await Promise.all([session.close(), session.close()]);
    await session.close();
  });

  test("a child exit rejects pending requests at once", async () => {
    const { session } = makeSession("exit", { requestTimeoutMs: 20_000 });
    const started = Date.now();
    await expect(session.start()).rejects.toThrow("Peer exited");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("close kills a grandchild of the peer too", async () => {
    const childFile = join(mkdtempSync(join(tmpdir(), "baton-gc-")), "pids");
    dirs.push(join(childFile, ".."));
    const { session } = makeSession("grandchild", {}, { FAKE_CHILD_FILE: childFile });
    await session.start();
    await waitFor(() => existsSync(childFile), "pid file");
    const grandchild = Number(readFileSync(childFile, "utf8").split(" ")[1]);
    expect(() => process.kill(grandchild, 0)).not.toThrow();
    await session.close();
    await waitFor(() => !isAlive(grandchild), "grandchild exit");
  });

  test("one line over the size cap is dropped and reported, and the session goes on", async () => {
    const { session, events } = makeSession("oversize");
    await session.start();
    await waitFor(() => events.some((e) => e.type === "error"), "error event");
    expect(events.find((e) => e.type === "error")).toMatchObject({
      message: expect.stringContaining("dropped one message"),
    });
    await session.send("hello");
    await waitFor(
      () => events.some((e) => e.type === "approval-requested"),
      "approval after oversize",
    );
    expect(isAlive(session.pid as number)).toBe(true);
  });

  test("a partial last line is reported, not dropped", async () => {
    const { session, events } = makeSession("partial");
    await session.start();
    await waitFor(() => events.some((e) => e.type === "error"), "error event");
    expect(events.filter((e) => e.type === "error")).toContainEqual(
      expect.objectContaining({ message: expect.stringContaining("partial line") }),
    );
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
