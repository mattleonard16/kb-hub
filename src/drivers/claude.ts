import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type {
  CanUseTool,
  HookCallback,
  HookJSONOutput,
  Options,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { EventHub, errorText } from "./events";
import { type Instructions, loadInstructions, scopedContext } from "./instructions";
import type {
  AgentEvent,
  AgentEventListener,
  AgentSession,
  ApprovalKind,
  TokenUsage,
} from "./types";

/** The part of the SDK's Query that the driver uses. */
export type ClaudeQuery = AsyncIterable<SDKMessage> & {
  initializationResult(): Promise<unknown>;
  interrupt(): Promise<unknown>;
  close(): void;
};

export type QueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => ClaudeQuery;

export type ClaudeOptions = {
  cwd: string;
  /** The person's own Claude Code executable. The SDK's bundled copy is never used. */
  executable: string;
  /** The whole environment of the child. Default process.env. Auth overrides are removed. */
  env?: Record<string, string | undefined>;
  resumeSessionId?: string;
  /** Sent only when set. Claude Code uses its own default otherwise. */
  model?: string;
  /** Default: the SDK's query(). */
  query?: QueryFn;
  closeTimeoutMs?: number;
};

const DECISIONS = ["accept", "decline", "cancel"];
// Plan sign-in only: each of these makes Claude Code bill or route requests somewhere else.
const AUTH_ENV = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]);
// Reads that change nothing. Claude Code itself still asks for a read outside the cwd.
const READ_ONLY = new Set(["Read", "Glob", "Grep", "TodoWrite"]);
// Their answers need more than allow or deny, or they change the permission mode.
const DISALLOWED = ["AskUserQuestion", "EnterPlanMode", "ExitPlanMode"];
const PATCH_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const MAX_TEXT_CHARS = 64 * 1024;
const MAX_LINE_CHARS = 2000;
const MAX_TRACKED_TOOLS = 512;
const STDERR_TAIL_CHARS = 2048;
const DEFAULT_CLOSE_TIMEOUT_MS = 5000;

const initResult = z
  .object({
    account: z
      .object({
        subscriptionType: z.string().optional(),
        apiKeySource: z.string().optional(),
        apiProvider: z.string().optional(),
      })
      .loose(),
    hooks_applied: z.boolean().optional(),
  })
  .loose();
const systemInit = z
  .object({
    session_id: z.string(),
    model: z.string(),
    permissionMode: z.string(),
    apiKeySource: z.string(),
  })
  .loose();
const systemStatus = z.object({ permissionMode: z.string().optional() }).loose();
const blocks = z.array(z.object({ type: z.string() }).loose());
const assistantMessage = z
  .object({ parent_tool_use_id: z.string().nullable(), message: z.object({ content: blocks }) })
  .loose();
const textBlock = z.object({ text: z.string() }).loose();
const toolUseBlock = z
  .object({ id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()) })
  .loose();
const userMessage = z
  .object({ message: z.object({ content: z.union([z.string(), blocks]) }).loose() })
  .loose();
const toolResultBlock = z
  .object({ tool_use_id: z.string(), is_error: z.boolean().optional(), content: z.unknown() })
  .loose();
const resultMessage = z
  .object({
    subtype: z.string(),
    is_error: z.boolean(),
    result: z.string().optional(),
    errors: z.array(z.string()).optional(),
    usage: z
      .object({
        input_tokens: z.number(),
        output_tokens: z.number(),
        cache_creation_input_tokens: z.number().nullish(),
        cache_read_input_tokens: z.number().nullish(),
      })
      .loose()
      .optional(),
  })
  .loose();
const hookInput = z
  .object({
    tool_name: z.string(),
    tool_use_id: z.string(),
    tool_input: z.record(z.string(), z.unknown()).optional().catch(undefined),
  })
  .loose();

type Pending = {
  input: Record<string, unknown>;
  answer: Promise<PermissionResult>;
  settle(result: PermissionResult): void;
};
type ToolCall = { name: string; command?: string; path?: string };

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}… (${text.length - max} more characters)`;

const deny = (message: string, interrupt: boolean): PermissionResult => ({
  behavior: "deny",
  message,
  interrupt,
});

const preToolUse = (
  permissionDecision: "ask" | "deny",
  reason: string,
  additionalContext?: string,
): HookJSONOutput => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision,
    permissionDecisionReason: reason,
    ...(additionalContext ? { additionalContext } : {}),
  },
});

function planOnlyEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (e): e is [string, string] => e[1] !== undefined && !AUTH_ENV.has(e[0]),
    ),
  );
}

/** Why this sign-in or this session setup cannot run under Baton, if it cannot. */
function startRefusal(init: z.infer<typeof initResult>): string | undefined {
  const { apiProvider, apiKeySource, subscriptionType } = init.account;
  if (apiProvider !== "firstParty")
    return `Claude Code signs in through "${apiProvider ?? "unknown"}", not a Claude plan. Baton runs Claude Code on your plan only.`;
  if (apiKeySource !== undefined && apiKeySource !== "none")
    return `Claude Code uses an API key (${apiKeySource}), not your Claude plan. Baton runs Claude Code on your plan only.`;
  if (!subscriptionType)
    return "Claude Code is not signed in to a Claude plan. Run claude, then /login with your plan account.";
  if (init.hooks_applied !== true)
    return "Claude Code did not register Baton's approval hook, so it could approve tool calls without you.";
  return undefined;
}

function kindOf(toolName: string): ApprovalKind {
  if (toolName === "Bash") return "command";
  return PATCH_TOOLS.has(toolName) ? "patch" : "tool";
}

// A command is shown whole: the person must see everything they approve.
function summarize(toolName: string, input: Record<string, unknown>): string {
  if (toolName === "Bash" && typeof input.command === "string") {
    const flags = [
      input.run_in_background === true ? "in the background" : undefined,
      input.dangerouslyDisableSandbox === true ? "with the sandbox off" : undefined,
    ].filter(Boolean);
    return flags.length ? `${input.command}  (${flags.join(", ")})` : input.command;
  }
  const path = pathOf(input);
  if (path) return `${toolName} ${path}`;
  return clip(`${toolName} ${JSON.stringify(input)}`, MAX_LINE_CHARS);
}

function pathOf(input: Record<string, unknown>): string | undefined {
  if (typeof input.file_path === "string") return input.file_path;
  return typeof input.notebook_path === "string" ? input.notebook_path : undefined;
}

// Glob and Grep name a search root in `path`; it counts only as a place the rule can match.
function targetPath(toolName: string, input: Record<string, unknown>): string | undefined {
  const path = pathOf(input);
  if (path) return path;
  const search = toolName === "Glob" || toolName === "Grep";
  return search && typeof input.path === "string" ? input.path : undefined;
}

function realCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

function exitCodeOf(content: unknown): number | undefined {
  let lead = "";
  if (typeof content === "string") lead = content.slice(0, 80);
  else if (Array.isArray(content)) {
    const first: unknown = content[0];
    if (first && typeof first === "object" && "text" in first && typeof first.text === "string")
      lead = first.text.slice(0, 80);
  }
  const match = /^Exit code (\d+)/.exec(lead);
  return match ? Number(match[1]) : undefined;
}

/** The prompts of one session, in order. Ends when the session closes. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private wake: (() => void) | undefined;
  private ended = false;

  push(message: SDKUserMessage): void {
    this.items.push(message);
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    for (;;) {
      const next = this.items.shift();
      if (next) yield next;
      else if (this.ended) return;
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}

/**
 * Drives the person's own Claude Code through the Agent SDK, on their Claude plan sign-in.
 * No user, project or local settings are loaded, the permission mode is "default", and a
 * PreToolUse hook sends every tool call but plain reads to canUseTool, so allow rules and
 * modes cannot answer a gate for the person. A tool that runs without the person's answer
 * stops the turn.
 */
export class ClaudeSession implements AgentSession {
  readonly vendor = "claude" as const;
  private readonly events = new EventHub();
  private readonly approvals = new Map<string, Pending>();
  /** Tool calls the person approved, until their PostToolUse hook runs. */
  private readonly approved = new Set<string>();
  private readonly denied = new Set<string>();
  private readonly tools = new Map<string, ToolCall>();
  private readonly inbox = new Inbox();
  private query: ClaudeQuery | undefined;
  private pumping: Promise<void> | undefined;
  private id: string | undefined;
  private turnId: string | undefined;
  private interrupting = false;
  private closing = false;
  private refusal: string | undefined;
  private stderrTail = "";
  private instructions: Instructions = { append: "", scoped: [], skipped: [], root: "" };
  /** Scoped rule files already sent to the model in this session. */
  private readonly sentRules = new Set<string>();

  constructor(private readonly options: ClaudeOptions) {}

  get sessionId(): string | undefined {
    return this.id;
  }

  onEvent(listener: AgentEventListener): () => void {
    return this.events.on(listener);
  }

  async start(): Promise<void> {
    if (this.query) throw new Error("Session already started");
    const { cwd, executable, env = process.env, resumeSessionId, model } = this.options;
    const run = this.options.query ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
    // close() can run while the SDK loads; spawning after it would leave a child nobody closes.
    if (this.closing) throw new Error("session closed before it started");
    // settingSources is empty, so Claude Code reads no CLAUDE.md. Baton loads it in memory.
    try {
      this.instructions = loadInstructions(cwd);
    } catch (error) {
      this.emit({
        type: "notice",
        message: `Could not load project instructions: ${errorText(error)}`,
      });
    }
    const { skipped } = this.instructions;
    if (skipped.length > 0) {
      const list = skipped.map((skip) => `${skip.path} (${skip.reason})`).join(", ");
      this.emit({ type: "notice", message: `Project instructions not loaded: ${list}` });
    }
    const { append } = this.instructions;
    const query = run({
      prompt: this.inbox,
      options: {
        cwd,
        pathToClaudeCodeExecutable: executable,
        env: planOnlyEnv(env),
        // The person's settings files hold allow rules, a default mode and hooks. Each of
        // them can answer a gate before canUseTool runs.
        settingSources: [],
        systemPrompt: { type: "preset", preset: "claude_code", ...(append ? { append } : {}) },
        permissionMode: "default",
        disallowedTools: DISALLOWED,
        hooks: {
          PreToolUse: [{ hooks: [this.gateHook], onFailure: "block" }],
          PostToolUse: [{ hooks: [this.auditHook] }],
          PostToolUseFailure: [{ hooks: [this.auditHook] }],
        },
        canUseTool: this.canUseTool,
        stderr: (data) => {
          this.stderrTail = (this.stderrTail + data).slice(-STDERR_TAIL_CHARS);
        },
        ...(resumeSessionId ? { resume: resumeSessionId } : {}),
        ...(model ? { model } : {}),
      },
    });
    this.query = query;
    this.pumping = this.pump(query);
    try {
      const refusal = startRefusal(initResult.parse(await query.initializationResult()));
      if (refusal) throw new Error(refusal);
    } catch (error) {
      await this.close();
      const tail = this.stderrTail.trim();
      throw new Error(`${errorText(error)}${tail ? `: ${tail.slice(-300)}` : ""}`);
    }
  }

  async send(prompt: string): Promise<void> {
    if (!this.query) throw new Error("Session not started");
    if (this.refusal) throw new Error(this.refusal);
    if (this.turnId) throw new Error("A turn is already running");
    this.turnId = randomUUID();
    this.interrupting = false;
    this.inbox.push({
      type: "user",
      message: { role: "user", content: prompt },
      parent_tool_use_id: null,
    });
    this.emit({ type: "turn-started", turnId: this.turnId });
  }

  async answerApproval(id: string, decision: unknown): Promise<void> {
    const pending = this.approvals.get(id);
    if (!pending) throw new Error(`No pending approval with id ${id}`);
    let result: PermissionResult;
    if (decision === "accept") result = { behavior: "allow", updatedInput: pending.input };
    else if (decision === "decline") result = deny("The person denied this tool call.", false);
    else if (decision === "cancel") result = deny("The person cancelled the turn.", true);
    else throw new Error(`Claude Code has no decision "${String(decision)}"`);
    this.approvals.delete(id);
    if (result.behavior === "deny") this.denied.add(id);
    else this.approved.add(id);
    if (decision === "cancel") this.interrupting = true;
    pending.settle(result);
  }

  async interrupt(): Promise<void> {
    if (!this.turnId) throw new Error("No active turn to interrupt");
    this.interrupting = true;
    this.clearApprovals("turn interrupted");
    await this.requireQuery().interrupt();
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.clearApprovals("session closed");
    this.inbox.end();
    this.query?.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS);
    });
    await Promise.race([this.pumping, timeout]);
    clearTimeout(timer);
  }

  private readonly gateHook: HookCallback = async (input) => {
    const { tool_name, tool_input } = hookInput.parse(input);
    if (this.refusal) return preToolUse("deny", this.refusal);
    // Context never changes a decision: reads stay undecided and the rest stay "ask".
    const context = this.ruleContext(tool_name, tool_input ?? {});
    if (READ_ONLY.has(tool_name))
      return context
        ? { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context } }
        : {};
    return preToolUse("ask", "Baton sends every tool call to the person", context);
  };

  private ruleContext(toolName: string, input: Record<string, unknown>): string | undefined {
    const path = targetPath(toolName, input);
    if (!path || !this.instructions.scoped.length) return undefined;
    const { scoped, root } = this.instructions;
    return scopedContext(scoped, root, resolve(this.options.cwd, path), this.sentRules);
  }

  // A failed tool may still have done its work, so PostToolUseFailure is checked too. An
  // unreadable report is treated as a tool that ran without the person.
  private readonly auditHook: HookCallback = async (input) => {
    const parsed = hookInput.safeParse(input);
    if (!parsed.success) {
      this.refuse("Baton could not read which tool Claude Code ran, so it stopped the turn.");
      return {};
    }
    const { tool_name, tool_use_id } = parsed.data;
    if (!this.approved.delete(tool_use_id) && !READ_ONLY.has(tool_name)) {
      this.refuse(
        `${tool_name} ran without your approval: something in Claude Code answered for you. Baton stopped the turn.`,
      );
    }
    return {};
  };

  private readonly canUseTool: CanUseTool = (
    toolName,
    input,
    { signal, toolUseID, defaultToNo },
  ) => {
    if (this.refusal) return Promise.resolve(deny(this.refusal, true));
    // After a cancel, Claude Code can still ask about the turn's other tool calls.
    if (this.interrupting) return Promise.resolve(deny("The person stopped this turn.", true));
    // A request sent again (after a reinitialize) gets the answer of the gate already open.
    const open = this.approvals.get(toolUseID);
    if (open) return open.answer;
    if (signal.aborted) return Promise.resolve(deny("The request was withdrawn.", true));
    let resolve: (result: PermissionResult) => void = () => {};
    const answer = new Promise<PermissionResult>((r) => {
      resolve = r;
    });
    const withdraw = () =>
      this.clearApprovals("Claude Code no longer waits for an answer", toolUseID);
    signal.addEventListener("abort", withdraw, { once: true });
    this.approvals.set(toolUseID, {
      input,
      answer,
      settle: (result) => {
        signal.removeEventListener("abort", withdraw);
        resolve(result);
      },
    });
    this.emit({
      type: "approval-requested",
      id: toolUseID,
      kind: kindOf(toolName),
      summary: summarize(toolName, input),
      options: DECISIONS,
      raw: { toolName, input },
      ...(defaultToNo ? { confirm: true } : {}),
    });
    return answer;
  };

  /** Stops the session for good: every later gate is denied and the active turn ends. */
  private refuse(reason: string): void {
    if (this.refusal) return;
    this.refusal = reason;
    this.emit({ type: "error", message: reason });
    if (this.turnId) {
      this.interrupt().catch((error) =>
        this.emit({ type: "error", message: `Could not stop the turn: ${errorText(error)}` }),
      );
    }
  }

  private clearApprovals(reason: string, only?: string): void {
    const keys = only === undefined ? [...this.approvals.keys()] : [only];
    for (const key of keys) {
      const pending = this.approvals.get(key);
      if (!pending) continue;
      this.approvals.delete(key);
      this.denied.add(key);
      pending.settle(deny(reason, true));
      this.emit({ type: "approval-resolved", id: key, reason });
    }
  }

  private async pump(query: ClaudeQuery): Promise<void> {
    let failure: string | undefined;
    try {
      for await (const message of query) this.onMessage(message);
    } catch (error) {
      failure = errorText(error);
    }
    if (this.closing) return;
    this.clearApprovals("claude exited");
    const tail = this.stderrTail.trim().slice(-300);
    this.emit({
      type: "error",
      message: `claude exited unexpectedly: ${failure ?? (tail || "its output ended")}`,
    });
  }

  // One unreadable or oversize message must not end the turn. An unreadable init or status
  // may hide an API key or a permission mode, so it stops the session; an unreadable result
  // still ends the turn, or the run would wait for it forever.
  private onMessage(message: SDKMessage): void {
    let events: AgentEvent[];
    try {
      events = this.translate(message);
    } catch (error) {
      const reason = `Unreadable "${message.type}" message: ${errorText(error).slice(0, 300)}`;
      if (message.type === "system" && (message.subtype === "init" || message.subtype === "status"))
        this.refuse(`${reason}. Baton cannot check who answers gates, so it stopped the turn.`);
      events = [{ type: "error", message: reason }];
      if (message.type === "result") events.push(this.endTurn("failed"));
    }
    for (const event of events) this.emit(event);
  }

  private translate(message: SDKMessage): AgentEvent[] {
    switch (message.type) {
      case "system":
        if (message.subtype === "init") this.onInit(systemInit.parse(message));
        else if (message.subtype === "status") {
          const { permissionMode } = systemStatus.parse(message);
          if (permissionMode !== undefined) this.checkMode(permissionMode);
        }
        return [];
      case "assistant":
        return this.translateAssistant(assistantMessage.parse(message));
      case "user": {
        const { content } = userMessage.parse(message).message;
        return typeof content === "string" ? [] : content.flatMap((b) => this.translateResult(b));
      }
      case "result":
        return this.translateEnd(resultMessage.parse(message));
      default:
        return [];
    }
  }

  private onInit(init: z.infer<typeof systemInit>): void {
    if (this.id === undefined) {
      this.id = init.session_id;
      this.emit({
        type: "session-started",
        vendor: "claude",
        sessionId: init.session_id,
        model: init.model,
      });
    }
    if (init.apiKeySource !== "none") {
      this.refuse(
        `Claude Code uses an API key (${init.apiKeySource}), not your Claude plan. Baton stopped the turn.`,
      );
    }
    this.checkMode(init.permissionMode);
  }

  private checkMode(mode: string): void {
    if (mode === "default") return;
    this.refuse(
      `Claude Code put this session in "${mode}" permission mode, where it can answer gates without you. Baton stopped the turn.`,
    );
  }

  private translateAssistant(message: z.infer<typeof assistantMessage>): AgentEvent[] {
    const events: AgentEvent[] = [];
    for (const block of message.message.content) {
      if (block.type === "text" && message.parent_tool_use_id === null) {
        const { text } = textBlock.parse(block);
        if (text.trim()) events.push({ type: "agent-message", text: clip(text, MAX_TEXT_CHARS) });
      } else if (block.type === "tool_use") {
        const call = this.track(toolUseBlock.parse(block));
        if (call.command !== undefined)
          events.push({ type: "command", command: call.command, finished: false });
      }
    }
    return events;
  }

  private track(block: z.infer<typeof toolUseBlock>): ToolCall {
    if (this.tools.size >= MAX_TRACKED_TOOLS) {
      const oldest = this.tools.keys().next().value;
      if (oldest !== undefined) this.tools.delete(oldest);
    }
    const { command } = block.input;
    const path = pathOf(block.input);
    const call: ToolCall = {
      name: block.name,
      ...(block.name === "Bash" && typeof command === "string"
        ? { command: clip(command, MAX_LINE_CHARS) }
        : {}),
      ...(path ? { path } : {}),
    };
    this.tools.set(block.id, call);
    return call;
  }

  private translateResult(block: { type: string }): AgentEvent[] {
    if (block.type !== "tool_result") return [];
    const { tool_use_id, is_error, content } = toolResultBlock.parse(block);
    const call = this.tools.get(tool_use_id);
    this.tools.delete(tool_use_id);
    if (this.denied.delete(tool_use_id) || !call) return [];
    if (call.command !== undefined) {
      const exitCode = is_error ? exitCodeOf(content) : 0;
      return [
        {
          type: "command",
          command: call.command,
          finished: true,
          ...(exitCode === undefined ? {} : { exitCode }),
        },
      ];
    }
    if (PATCH_TOOLS.has(call.name) && !is_error && call.path)
      return [{ type: "file-change", paths: [this.display(call.path)] }];
    return [];
  }

  // Claude Code reports real paths, so a cwd behind a symlink (macOS /var) is resolved too.
  private display(path: string): string {
    for (const root of [this.options.cwd, realCwd(this.options.cwd)]) {
      const inside = relative(root, path);
      if (inside && !inside.startsWith("..") && !isAbsolute(inside)) return inside;
    }
    return path;
  }

  private translateEnd(result: z.infer<typeof resultMessage>): AgentEvent[] {
    const clean = result.subtype === "success" && !result.is_error;
    const failed = result.subtype === "success" ? "failed" : result.subtype;
    const u = result.usage;
    const inputTokens = u
      ? u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
      : 0;
    const done = this.endTurn(
      clean ? "completed" : failed,
      u && {
        inputTokens,
        outputTokens: u.output_tokens,
        totalTokens: inputTokens + u.output_tokens,
      },
    );
    if (clean || done.status === "interrupted") return [done];
    const problem = result.errors?.join("; ") || result.result || result.subtype;
    return [{ type: "error", message: problem.slice(0, 300) }, done];
  }

  /** Clears the turn's state. A turn the person or Baton stopped is "interrupted". */
  private endTurn(
    status: string,
    usage?: TokenUsage,
  ): Extract<AgentEvent, { type: "turn-completed" }> {
    const turnId = this.turnId ?? "unknown";
    this.turnId = undefined;
    this.clearApprovals("the turn ended");
    this.approved.clear();
    this.denied.clear();
    this.tools.clear();
    const final = this.interrupting ? "interrupted" : status;
    this.interrupting = false;
    return { type: "turn-completed", turnId, status: final, ...(usage ? { usage } : {}) };
  }

  private emit(event: AgentEvent): void {
    this.events.emit(event);
  }

  private requireQuery(): ClaudeQuery {
    if (!this.query) throw new Error("Session not started");
    return this.query;
  }
}
