import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSession } from "../src/drivers/claude";
import { CodexSession } from "../src/drivers/codex";
import type { AgentEvent, AgentSession } from "../src/drivers/types";
import { FakeClaude } from "./fake-claude";

const FAKE_CODEX = join(import.meta.dir, "fixtures", "fake-codex-app-server.ts");

async function waitFor(check: () => boolean, what: string) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

async function recordTurn(session: AgentSession, events: AgentEvent[]): Promise<AgentEvent[]> {
  await session.start();
  await session.send("go");
  await waitFor(() => events.some((e) => e.type === "approval-requested"), "a gate");
  const gate = events.find((e) => e.type === "approval-requested");
  await session.answerApproval(gate?.type === "approval-requested" ? gate.id : "", "accept");
  await waitFor(() => events.some((e) => e.type === "turn-completed"), "the end of the turn");
  return events;
}

export async function recordClaudeTurn(): Promise<AgentEvent[]> {
  const dir = mkdtempSync(join(tmpdir(), "baton-turn-claude-"));
  const session = new ClaudeSession({
    cwd: dir,
    executable: "/opt/person/bin/claude",
    env: { HOME: "/home/person" },
    query: new FakeClaude().query,
    closeTimeoutMs: 200,
  });
  const events: AgentEvent[] = [];
  session.onEvent((event) => events.push(event));
  try {
    return await recordTurn(session, events);
  } finally {
    await session.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function recordCodexTurn(): Promise<AgentEvent[]> {
  const dir = mkdtempSync(join(tmpdir(), "baton-turn-codex-"));
  const session = new CodexSession({
    cwd: dir,
    binary: process.execPath,
    args: [FAKE_CODEX, "normal"],
    env: {},
  });
  const events: AgentEvent[] = [];
  session.onEvent((event) => events.push(event));
  try {
    return await recordTurn(session, events);
  } finally {
    await session.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** n mixed events between session-started and turn-completed. Texts reach 100 KB and paths never repeat. */
export function longTurn(n: number): AgentEvent[] {
  const events: AgentEvent[] = [
    { type: "session-started", vendor: "claude", sessionId: "long", model: "fake" },
    { type: "turn-started", turnId: "long-turn" },
  ];
  for (let i = 0; i < n; i++) {
    switch (i % 4) {
      case 0:
        events.push({ type: "command", command: `cmd-${i}`, finished: false });
        break;
      case 1:
        events.push({ type: "command", command: `cmd-${i - 1}`, finished: true, exitCode: 0 });
        break;
      case 2:
        events.push({ type: "file-change", paths: [`src/file-${i}.ts`] });
        break;
      default:
        events.push({
          type: "agent-message",
          text: i % 20 === 3 ? "x".repeat(100_000) : `message ${i}`,
        });
    }
  }
  events.push({
    type: "turn-completed",
    turnId: "long-turn",
    status: "completed",
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
  });
  return events;
}
