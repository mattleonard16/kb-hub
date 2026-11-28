// Fake "codex app-server" for driver tests. Usage: bun fake-codex-app-server.ts <mode>
// Modes: normal, malformed, silent, exit (dies on initialize), complete (turn ends with an approval
// pending), resolved and resolved-end (server withdraws the approval; -end also ends the turn),
// unsupported (sends a request Baton must refuse), other (sends a permissions request),
// grandchild (spawns a sleeping child, pids in FAKE_CHILD_FILE), oversize (one 9 MB line),
// partial (output ends mid-line), reviewer (thread/start reports Codex's own approvals reviewer),
// autoreview (Codex's reviewer answers an approval itself). Set FAKE_LOG to a file path to record every inbound message.
import { appendFileSync, writeFileSync } from "node:fs";

const mode = process.argv[2] ?? "normal";
const logPath = process.env.FAKE_LOG;
if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method: string, params: object) => send({ method, params });
if (mode === "grandchild" && process.env.FAKE_CHILD_FILE) {
  const child = Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] });
  writeFileSync(process.env.FAKE_CHILD_FILE, `${process.pid} ${child.pid}`);
}
const turn = (status: string) => ({ id: "turn-1", status, items: [], error: null });

const approvalId = 900;

function runTurn() {
  notify("turn/started", { threadId: "thread-1", turn: turn("inProgress") });
  notify("item/completed", { item: { type: "agentMessage", id: "m1", text: "working" }, threadId: "thread-1", turnId: "turn-1" });
  const command = { type: "commandExecution", id: "c1", command: "ls -la", exitCode: null };
  notify("item/started", { item: command, threadId: "thread-1", turnId: "turn-1" });
  if (mode === "autoreview") {
    notify("item/autoApprovalReview/completed", {
      threadId: "thread-1",
      turnId: "turn-1",
      reviewId: "r1",
      targetItemId: "c1",
      review: { status: "approved", riskLevel: "low", userAuthorization: null, rationale: "safe" },
    });
    notify("turn/completed", { threadId: "thread-1", turn: turn("completed") });
    return;
  }
  if (mode === "unsupported") {
    send({ id: 901, method: "item/unknown/thing", params: {} });
    return;
  }
  send({
    id: approvalId,
    method: mode === "other" ? "item/permissions/requestApproval" : "item/commandExecution/requestApproval",
    params: { threadId: "thread-1", turnId: "turn-1", itemId: "c1", command: "ls -la" },
  });
  if (mode === "complete") notify("turn/completed", { threadId: "thread-1", turn: turn("completed") });
  if (mode === "resolved" || mode === "resolved-end")
    notify("serverRequest/resolved", { threadId: "thread-1", requestId: approvalId });
  if (mode === "resolved-end")
    notify("turn/completed", { threadId: "thread-1", turn: turn("interrupted") });
}

function afterApproval() {
  notify("item/completed", { item: { type: "commandExecution", id: "c1", command: "ls -la", exitCode: 0 }, threadId: "thread-1", turnId: "turn-1" });
  notify("item/completed", { item: { type: "fileChange", id: "f1", changes: [{ path: "a.txt" }] }, threadId: "thread-1", turnId: "turn-1" });
  notify("thread/tokenUsage/updated", {
    threadId: "thread-1",
    turnId: "turn-1",
    tokenUsage: { last: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
  });
  notify("turn/completed", { threadId: "thread-1", turn: turn("completed") });
}

function handle(message: { id?: number | string; method?: string; result?: unknown }) {
  if (logPath) appendFileSync(logPath, `${JSON.stringify(message)}\n`);
  if (message.method === undefined) {
    if (message.id === approvalId) afterApproval();
    return;
  }
  switch (message.method) {
    case "initialize":
      if (mode === "exit") process.exit(3);
      if (mode !== "silent") send({ id: message.id, result: { userAgent: "fake/1.0" } });
      break;
    case "thread/start":
    case "thread/resume":
      send({
        id: message.id,
        result: {
          thread: { id: "thread-1" },
          model: "fake-model",
          ...(mode === "reviewer" ? { approvalsReviewer: "guardian_subagent" } : {}),
        },
      });
      if (mode === "malformed") process.stdout.write("this is not json\n");
      if (mode === "oversize") process.stdout.write(`${"x".repeat(9 * 1024 * 1024)}\n`);
      if (mode === "partial") process.stdout.write('{"method":"x"', () => process.exit(0));
      break;
    case "turn/start":
      send({ id: message.id, result: { turn: turn("inProgress") } });
      runTurn();
      break;
    case "turn/interrupt":
      send({ id: message.id, result: {} });
      notify("turn/completed", { threadId: "thread-1", turn: turn("interrupted") });
      break;
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim()) handle(JSON.parse(line));
    newline = buffer.indexOf("\n");
  }
});
