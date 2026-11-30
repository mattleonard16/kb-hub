import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ClaudeOptions, ClaudeSession } from "../src/drivers/claude";
import type { AgentEvent } from "../src/drivers/types";
import { assistant, FakeClaude, initMessage, resultMessage, toolResult } from "./fake-claude";

const sessions: ClaudeSession[] = [];
const dirs: string[] = [];

function makeSession(fake = new FakeClaude(), extra: Partial<ClaudeOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "baton-claude-"));
  dirs.push(dir);
  const session = new ClaudeSession({
    cwd: dir,
    executable: "/opt/person/bin/claude",
    env: { HOME: "/home/person" },
    query: fake.query,
    closeTimeoutMs: 200,
    ...extra,
  });
  sessions.push(session);
  const events: AgentEvent[] = [];
  session.onEvent((event) => events.push(event));
  return { session, events, fake, dir };
}

async function waitFor(check: () => boolean, what: string) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

const gateOf = (events: AgentEvent[]) =>
  events.find(
    (e): e is Extract<AgentEvent, { type: "approval-requested" }> =>
      e.type === "approval-requested",
  );
const ended = (events: AgentEvent[]) => events.find((e) => e.type === "turn-completed");
const errors = (events: AgentEvent[]) =>
  events.flatMap((e) => (e.type === "error" ? [e.message] : []));

async function answerFirstGate(decision: string) {
  const s = makeSession();
  await s.session.start();
  await s.session.send("go");
  await waitFor(() => gateOf(s.events) !== undefined, "a gate");
  await s.session.answerApproval(gateOf(s.events)?.id ?? "", decision);
  await waitFor(() => ended(s.events) !== undefined, "the end of the turn");
  return s;
}

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("claude driver: start", () => {
  test("the session loads none of the person's settings files and runs their own claude", async () => {
    const { session, fake } = makeSession();
    await session.start();
    expect(fake.options).toMatchObject({
      settingSources: [],
      permissionMode: "default",
      pathToClaudeCodeExecutable: "/opt/person/bin/claude",
    });
    expect(fake.options?.allowDangerouslySkipPermissions).toBeUndefined();
    expect(typeof fake.options?.canUseTool).toBe("function");
    expect(fake.options?.disallowedTools).toEqual([
      "AskUserQuestion",
      "EnterPlanMode",
      "ExitPlanMode",
    ]);
    const hooks = fake.options?.hooks;
    expect(hooks?.PreToolUse?.[0]).toMatchObject({ onFailure: "block" });
    expect(hooks?.PreToolUse?.[0]?.matcher).toBeUndefined();
    expect(hooks?.PostToolUse).toHaveLength(1);
    expect(hooks?.PostToolUseFailure).toHaveLength(1);
  });

  test("the child gets no API key, auth token or base URL, and keeps the rest of the env", async () => {
    const { session, fake } = makeSession(new FakeClaude(), {
      env: {
        HOME: "/home/person",
        ANTHROPIC_API_KEY: "sk-ant-x",
        ANTHROPIC_AUTH_TOKEN: "tok",
        ANTHROPIC_BASE_URL: "https://proxy.example",
      },
    });
    await session.start();
    expect(fake.options?.env).toEqual({ HOME: "/home/person" });
  });

  test("start refuses a sign-in that is not a Claude plan, and closes the child", async () => {
    const accounts = [
      { apiProvider: "bedrock", subscriptionType: "Claude Max" },
      {
        apiProvider: "firstParty",
        apiKeySource: "ANTHROPIC_API_KEY",
        subscriptionType: "Claude Max",
      },
      { apiProvider: "firstParty" },
    ];
    for (const account of accounts) {
      const fake = new FakeClaude();
      fake.account = account;
      const { session } = makeSession(fake);
      await expect(session.start()).rejects.toThrow(/plan/);
      expect(fake.closed).toBe(true);
    }
  });

  test("start refuses when Claude Code did not register Baton's approval hook", async () => {
    for (const applied of [false, undefined]) {
      const fake = new FakeClaude();
      fake.hooksApplied = applied;
      await expect(makeSession(fake).session.start()).rejects.toThrow(/approval hook/);
    }
  });

  test("resume passes the session id to Claude Code", async () => {
    const { session, fake } = makeSession(new FakeClaude(), { resumeSessionId: "sess-9" });
    await session.start();
    expect(fake.options?.resume).toBe("sess-9");
  });
});

describe("claude driver: project instructions", () => {
  const files = {
    "CLAUDE.md": "PROJECT-RULES",
    ".claude/rules/api.md": '---\npaths:\n  - "src/**/*.ts"\n---\nAPI-RULE-BODY',
  };

  async function started() {
    const s = makeSession();
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(s.dir, name)), { recursive: true });
      writeFileSync(join(s.dir, name), text);
    }
    await s.session.start();
    const root = realpathSync(s.dir);
    const gate = async (tool_name: string, tool_input: Record<string, unknown>, id: string) =>
      (await s.fake.hook("PreToolUse", { tool_name, tool_use_id: id, tool_input }))
        .hookSpecificOutput;
    return { ...s, root, gate };
  }

  test("CLAUDE.md goes into the system prompt and settingSources stays empty", async () => {
    const { fake } = await started();
    expect(fake.options?.settingSources).toEqual([]);
    expect(fake.options?.systemPrompt).toMatchObject({ type: "preset", preset: "claude_code" });
    const prompt = fake.options?.systemPrompt;
    const append = typeof prompt === "object" && "append" in prompt ? (prompt.append ?? "") : "";
    expect(append).toContain("Contents of CLAUDE.md:\nPROJECT-RULES");
    expect(append).toContain("-> .claude/rules/api.md");
    expect(append).not.toContain("API-RULE-BODY");
  });

  test("a skipped instruction file is a notice to the person, not a failure", async () => {
    const s = makeSession();
    writeFileSync(join(s.dir, "CLAUDE.md"), "@../outside.md\nPROJECT-RULES");
    const events: AgentEvent[] = [];
    s.session.onEvent((event) => events.push(event));
    await s.session.start();
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    expect(events).toContainEqual({
      type: "notice",
      message: "Project instructions not loaded: ../outside.md (outside the repo)",
    });
  });

  test("a repo with no instructions still sends the claude_code preset, with no append", async () => {
    const { session, fake } = makeSession();
    await session.start();
    expect(fake.options?.systemPrompt).toEqual({ type: "preset", preset: "claude_code" });
  });

  test("a read of a matching path adds the rule once and decides nothing", async () => {
    const { gate, root } = await started();
    const first = await gate("Read", { file_path: join(root, "src/a.ts") }, "t1");
    expect(first?.additionalContext).toContain("API-RULE-BODY");
    expect(first?.permissionDecision).toBeUndefined();
    const second = await gate("Read", { file_path: join(root, "src/b.ts") }, "t2");
    expect(second?.additionalContext).toBeUndefined();
  });

  test("every other tool still asks, with or without a rule, and never allows", async () => {
    const { gate, root } = await started();
    const edited = await gate("Edit", { file_path: join(root, "src/a.ts") }, "t1");
    expect(edited?.permissionDecision).toBe("ask");
    expect(edited?.additionalContext).toContain("API-RULE-BODY");
    for (const [tool, input] of [
      ["Write", { file_path: join(root, "src/c.ts") }],
      ["Bash", { command: "ls" }],
      ["Edit", { file_path: join(root, "README.md") }],
    ] as const) {
      expect((await gate(tool, input, `x-${tool}`))?.permissionDecision).toBe("ask");
    }
  });
});

describe("claude driver: gates", () => {
  test("every tool call but a plain read goes to canUseTool, whatever rules allow it", async () => {
    const { session, fake } = makeSession();
    await session.start();
    const decide = async (tool_name: string) =>
      (await fake.hook("PreToolUse", { tool_name, tool_input: {}, tool_use_id: tool_name }))
        .hookSpecificOutput?.permissionDecision;
    for (const tool of ["Bash", "Write", "Edit", "WebFetch", "Agent", "mcp__srv__run"])
      expect(await decide(tool)).toBe("ask");
    for (const tool of ["Read", "Glob", "Grep"]) expect(await decide(tool)).toBeUndefined();
  });

  test("a gate offers accept, decline and cancel, and accept runs the call unchanged", async () => {
    const { events, fake } = await answerFirstGate("accept");
    expect(gateOf(events)).toMatchObject({
      kind: "command",
      summary: "ls -la",
      options: ["accept", "decline", "cancel"],
    });
    expect(fake.results).toEqual([{ behavior: "allow", updatedInput: { command: "ls -la" } }]);
    expect(ended(events)).toMatchObject({ status: "completed" });
  });

  test("decline denies the call and the turn goes on to finish", async () => {
    const { events, fake } = await answerFirstGate("decline");
    expect(fake.results[0]).toMatchObject({ behavior: "deny", interrupt: false });
    expect(ended(events)).toMatchObject({ status: "completed" });
    expect(events.some((e) => e.type === "command" && e.finished)).toBe(false);
  });

  test("cancel denies the call and stops the turn", async () => {
    const { events, fake } = await answerFirstGate("cancel");
    expect(fake.results[0]).toMatchObject({ behavior: "deny", interrupt: true });
    expect(ended(events)).toMatchObject({ status: "interrupted" });
  });

  test("a decision Claude Code does not have is refused and the gate stays open", async () => {
    const { session, events, fake } = makeSession();
    await session.start();
    await session.send("go");
    await waitFor(() => gateOf(events) !== undefined, "a gate");
    const id = gateOf(events)?.id ?? "";
    await expect(session.answerApproval(id, "acceptForSession")).rejects.toThrow(/no decision/);
    await session.answerApproval(id, "accept");
    await waitFor(() => ended(events) !== undefined, "the end of the turn");
    expect(fake.results).toHaveLength(1);
  });

  test("a request Claude Code says must not be approved by one stray key asks for confirmation", async () => {
    const fake = new FakeClaude();
    fake.turn = async (f) => {
      await f.tool("Bash", { command: "rm -rf build" }, "t1", { defaultToNo: true });
    };
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => gateOf(events) !== undefined, "a gate");
    expect(gateOf(events)?.confirm).toBe(true);
  });

  test("a request Claude Code withdraws is resolved and cannot be answered", async () => {
    const fake = new FakeClaude();
    const withdraw = new AbortController();
    fake.turn = async (f) => {
      await f.tool("Bash", { command: "ls" }, "t1", { signal: withdraw.signal });
    };
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => gateOf(events) !== undefined, "a gate");
    withdraw.abort();
    await waitFor(() => fake.results.length === 1, "the withdrawn answer");
    expect(events).toContainEqual({
      type: "approval-resolved",
      id: "t1",
      reason: "Claude Code no longer waits for an answer",
    });
    await expect(session.answerApproval("t1", "accept")).rejects.toThrow(/No pending/);
    expect(fake.results[0]?.behavior).toBe("deny");
  });

  test("a tool that ran without the person's answer stops the turn and every later gate is denied", async () => {
    const fake = new FakeClaude();
    let later: unknown;
    fake.turn = async (f) => {
      f.emit(initMessage());
      await f.tool("Write", { file_path: "x.txt", content: "x" }, "t1", { skipPermission: true });
      later = (await f.hook("PreToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "t2" }))
        .hookSpecificOutput?.permissionDecision;
    };
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => later !== undefined, "the later tool call");
    expect(errors(events).some((m) => m.includes("Write ran without your approval"))).toBe(true);
    expect(fake.interrupts).toBe(1);
    expect(later).toBe("deny");
  });

  test("a permission mode other than default stops the session, at the first turn or later", async () => {
    for (const message of [
      initMessage({ permissionMode: "acceptEdits" }),
      { type: "system", subtype: "status", status: null, permissionMode: "bypassPermissions" },
    ]) {
      const fake = new FakeClaude();
      fake.turn = async (f) => {
        f.emit(initMessage());
        f.emit(message);
      };
      const { session, events } = makeSession(fake);
      await session.start();
      await session.send("go");
      await waitFor(() => fake.interrupts === 1, "the turn to be stopped");
      expect(errors(events).some((m) => m.includes("permission mode"))).toBe(true);
    }
  });

  test("after a cancel, the turn's other tool calls are denied without a gate", async () => {
    const fake = new FakeClaude();
    let second: unknown;
    fake.turn = async (f) => {
      f.emit(initMessage());
      await f.tool("Bash", { command: "ls" }, "t1");
      second = (await f.tool("Bash", { command: "rm x" }, "t2")).result;
    };
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => gateOf(events) !== undefined, "a gate");
    await session.answerApproval("t1", "cancel");
    await waitFor(() => second !== undefined, "the second call");
    expect(second).toMatchObject({ behavior: "deny", interrupt: true });
    expect(events.filter((e) => e.type === "approval-requested")).toHaveLength(1);
  });

  test("an unreadable init or status stops the session", async () => {
    for (const message of [
      { type: "system", subtype: "init", session_id: "s" },
      { type: "system", subtype: "status", permissionMode: 7 },
    ]) {
      const fake = new FakeClaude();
      fake.turn = async (f) => f.emit(message);
      const { session, events } = makeSession(fake);
      await session.start();
      await session.send("go");
      await waitFor(() => fake.interrupts === 1, "the turn to be stopped");
      expect(errors(events).some((m) => m.includes("cannot check who answers gates"))).toBe(true);
    }
  });

  test("an API key reported at the first turn stops the session", async () => {
    const fake = new FakeClaude();
    fake.turn = async (f) => f.emit(initMessage({ apiKeySource: "ANTHROPIC_API_KEY" }));
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => fake.interrupts === 1, "the turn to be stopped");
    expect(errors(events).some((m) => m.includes("API key"))).toBe(true);
  });
});

describe("claude driver: audit", () => {
  async function auditAfter(setupTurn: (f: FakeClaude) => Promise<void>) {
    const fake = new FakeClaude();
    let finished = false;
    fake.turn = async (f) => {
      f.emit(initMessage());
      await setupTurn(f);
      finished = true;
    };
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => finished, "the scripted turn");
    return { events, fake };
  }
  const ranWithout = (events: AgentEvent[]) =>
    errors(events).some((m) => m.includes("ran without your approval"));

  test("a tool that runs after its gate was withdrawn stops the turn", async () => {
    const withdraw = new AbortController();
    const { events, fake } = await auditAfter(async (f) => {
      const asking = f.tool("Bash", { command: "ls" }, "t1", { signal: withdraw.signal });
      await Bun.sleep(5);
      withdraw.abort();
      await asking;
      await f.hook("PostToolUse", { tool_name: "Bash", tool_input: {}, tool_use_id: "t1" });
    });
    expect(ranWithout(events)).toBe(true);
    expect(fake.interrupts).toBe(1);
  });

  test("a request sent again shares the open gate and its answer, with no new events", async () => {
    const fake = new FakeClaude();
    const answers: unknown[] = [];
    fake.turn = async (f) => {
      const first = f.tool("Bash", { command: "ls" }, "t1");
      await Bun.sleep(5);
      const again = f.tool("Bash", { command: "ls" }, "t1");
      answers.push((await first).result, (await again).result);
    };
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => gateOf(events) !== undefined, "a gate");
    await Bun.sleep(20);
    await session.answerApproval("t1", "accept");
    await waitFor(() => answers.length === 2, "both answers");
    expect(answers).toEqual([
      { behavior: "allow", updatedInput: { command: "ls" } },
      { behavior: "allow", updatedInput: { command: "ls" } },
    ]);
    expect(events.filter((e) => e.type === "approval-requested")).toHaveLength(1);
    expect(events.some((e) => e.type === "approval-resolved")).toBe(false);
  });

  test("an unreadable tool report stops the turn", async () => {
    const { events } = await auditAfter(async (f) => {
      await f.hook("PostToolUse", { tool_input: {} });
    });
    expect(errors(events).some((m) => m.includes("could not read which tool"))).toBe(true);
  });

  test("a tool that ran and failed without an answer stops the turn too", async () => {
    const { events } = await auditAfter(async (f) => {
      await f.hook("PostToolUseFailure", { tool_name: "Bash", tool_input: {}, tool_use_id: "t9" });
    });
    expect(ranWithout(events)).toBe(true);
  });

  test("an approved tool and a plain read pass the audit", async () => {
    const fake = new FakeClaude();
    let finished = false;
    fake.turn = async (f) => {
      f.emit(initMessage());
      await f.tool("Bash", { command: "ls" }, "t1");
      await f.hook("PostToolUse", { tool_name: "Read", tool_input: {}, tool_use_id: "t2" });
      finished = true;
    };
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => gateOf(events) !== undefined, "a gate");
    await session.answerApproval("t1", "accept");
    await waitFor(() => finished, "the scripted turn");
    expect(ranWithout(events)).toBe(false);
    expect(fake.interrupts).toBe(0);
  });
});

describe("claude driver: events", () => {
  test("a turn becomes session, command, message, file change and completion events", async () => {
    const fake = new FakeClaude();
    const { session, events, dir } = makeSession(fake);
    fake.turn = async (f) => {
      f.emit(initMessage());
      f.emit(assistant([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "make" } }]));
      f.emit(toolResult("t1", "Exit code 2\nmake: *** failed", true));
      f.emit(assistant([{ type: "text", text: "fixing" }]));
      f.emit(
        assistant([
          { type: "tool_use", id: "t2", name: "Edit", input: { file_path: join(dir, "a.txt") } },
        ]),
      );
      f.emit(toolResult("t2", "ok"));
      f.emit(resultMessage());
    };
    await session.start();
    await session.send("go");
    await waitFor(() => ended(events) !== undefined, "the end of the turn");
    expect(events.filter((e) => e.type !== "turn-started")).toEqual([
      { type: "session-started", vendor: "claude", sessionId: "sess-1", model: "fake-claude" },
      { type: "command", command: "make", finished: false },
      { type: "command", command: "make", finished: true, exitCode: 2 },
      { type: "agent-message", text: "fixing" },
      { type: "file-change", paths: ["a.txt"] },
      {
        type: "turn-completed",
        turnId: expect.any(String),
        status: "completed",
        usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
      },
    ]);
    expect(session.sessionId).toBe("sess-1");
  });

  test("a huge message is clipped and an unreadable one does not end the turn", async () => {
    const fake = new FakeClaude();
    fake.turn = async (f) => {
      f.emit(initMessage());
      f.emit(assistant([{ type: "text", text: "x".repeat(200_000) }]));
      f.emit({ type: "assistant", message: "not an object" });
      f.emit(resultMessage());
    };
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => ended(events) !== undefined, "the end of the turn");
    const text = events.find((e) => e.type === "agent-message");
    expect(text?.type === "agent-message" && text.text.length).toBeLessThan(70_000);
    expect(errors(events).some((m) => m.startsWith('Unreadable "assistant" message'))).toBe(true);
    expect(ended(events)).toMatchObject({ status: "completed" });
  });

  test("an unreadable result still ends the turn, as failed", async () => {
    const fake = new FakeClaude();
    fake.turn = async (f) => {
      f.emit(initMessage());
      f.emit({ type: "result", subtype: "success" });
    };
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => ended(events) !== undefined, "the end of the turn");
    expect(ended(events)).toMatchObject({ status: "failed" });
    expect(errors(events).some((m) => m.startsWith('Unreadable "result" message'))).toBe(true);
  });

  test("a gate shows a background or unsandboxed command as such", async () => {
    const fake = new FakeClaude();
    fake.turn = async (f) => {
      await f.tool(
        "Bash",
        { command: "make", run_in_background: true, dangerouslyDisableSandbox: true },
        "t1",
      );
    };
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => gateOf(events) !== undefined, "a gate");
    expect(gateOf(events)?.summary).toBe("make  (in the background, with the sandbox off)");
  });

  test("when claude exits, a waiting gate is withdrawn and the run hears why", async () => {
    const fake = new FakeClaude();
    fake.turn = async (f) => {
      await f.tool("Bash", { command: "ls" }, "t1");
    };
    const { session, events } = makeSession(fake);
    await session.start();
    await session.send("go");
    await waitFor(() => gateOf(events) !== undefined, "a gate");
    fake.fail(new Error("Claude Code process exited with code 1"));
    await waitFor(() => errors(events).length > 0, "the exit");
    expect(errors(events)).toEqual([
      "claude exited unexpectedly: Claude Code process exited with code 1",
    ]);
    expect(events.some((e) => e.type === "approval-resolved" && e.id === "t1")).toBe(true);
  });
});

describe("ClaudeSession lifecycle", () => {
  test("a session closed before it starts never spawns Claude Code", async () => {
    const fake = new FakeClaude();
    let spawned = 0;
    const { session } = makeSession(fake, {
      query: (args) => {
        spawned++;
        return fake.query(args);
      },
    });
    await session.close();
    await expect(session.start()).rejects.toThrow("session closed before it started");
    expect(spawned).toBe(0);
  });
});
