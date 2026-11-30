import type {
  HookInput,
  HookJSONOutput,
  Options,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeQuery, QueryFn } from "../src/drivers/claude.ts";

type ToolOptions = { defaultToNo?: boolean; signal?: AbortSignal; skipPermission?: boolean };
type ToolRun = { ran: boolean; result?: PermissionResult };

/**
 * Stands in for the SDK's query() at the process boundary. It plays Claude Code's side of a
 * tool call: the PreToolUse hook, canUseTool when the hook asks, and PostToolUse when it ran.
 */
export class FakeClaude {
  options: Options | undefined;
  readonly prompts: string[] = [];
  readonly results: PermissionResult[] = [];
  interrupts = 0;
  closed = false;
  account: Record<string, unknown> = { subscriptionType: "Claude Max", apiProvider: "firstParty" };
  hooksApplied: boolean | undefined = true;
  /** Runs once for each prompt. */
  turn: (fake: FakeClaude) => Promise<void> = standardTurn;
  private readonly queue: SDKMessage[] = [];
  private wake: (() => void) | undefined;
  private ended = false;
  private failure: Error | undefined;

  readonly query: QueryFn = ({ prompt, options }) => {
    this.options = options;
    void this.read(prompt);
    return this.handle();
  };

  emit(message: Record<string, unknown>): void {
    this.queue.push(message as unknown as SDKMessage);
    this.wake?.();
  }

  fail(error: Error): void {
    this.failure = error;
    this.wake?.();
  }

  async hook(
    event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure",
    input: Record<string, unknown>,
  ) {
    let out: HookJSONOutput = {};
    for (const matcher of this.options?.hooks?.[event] ?? []) {
      for (const hook of matcher.hooks) {
        out = await hook({ hook_event_name: event, ...input } as unknown as HookInput, undefined, {
          signal: new AbortController().signal,
        });
      }
    }
    return out as {
      hookSpecificOutput?: { permissionDecision?: string; additionalContext?: string };
    };
  }

  async tool(
    name: string,
    input: Record<string, unknown>,
    id: string,
    opts: ToolOptions = {},
  ): Promise<ToolRun> {
    // Claude Code writes its messages before it asks, so the driver has read them all.
    while (this.queue.length > 0) await Bun.sleep(1);
    await Bun.sleep(1);
    const base = { tool_name: name, tool_input: input, tool_use_id: id };
    const decision = (await this.hook("PreToolUse", base)).hookSpecificOutput?.permissionDecision;
    if (decision === "deny") return { ran: false };
    let result: PermissionResult | undefined;
    const canUseTool = this.options?.canUseTool;
    if (decision === "ask" && !opts.skipPermission && canUseTool) {
      const answer = await canUseTool(name, input, {
        signal: opts.signal ?? new AbortController().signal,
        toolUseID: id,
        requestId: `req-${id}`,
        ...(opts.defaultToNo ? { defaultToNo: true } : {}),
      });
      result = answer ?? undefined;
      if (result) this.results.push(result);
    }
    const ran = !result || result.behavior === "allow";
    if (ran) await this.hook("PostToolUse", { ...base, tool_response: {} });
    return result ? { ran, result } : { ran };
  }

  private async read(prompt: AsyncIterable<SDKUserMessage>): Promise<void> {
    for await (const message of prompt) {
      const { content } = message.message;
      this.prompts.push(typeof content === "string" ? content : "");
      await this.turn(this);
    }
  }

  private handle(): ClaudeQuery {
    const fake = this;
    return {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const next = fake.queue.shift();
          if (next) yield next;
          else if (fake.failure) throw fake.failure;
          else if (fake.ended) return;
          else await new Promise<void>((resolve) => (fake.wake = resolve));
        }
      },
      initializationResult: async () => ({
        account: fake.account,
        ...(fake.hooksApplied === undefined ? {} : { hooks_applied: fake.hooksApplied }),
      }),
      interrupt: async () => {
        fake.interrupts++;
      },
      close: () => {
        fake.closed = true;
        fake.ended = true;
        fake.wake?.();
      },
    };
  }
}

export const initMessage = (over: Record<string, unknown> = {}) => ({
  type: "system",
  subtype: "init",
  session_id: "sess-1",
  model: "fake-claude",
  permissionMode: "default",
  apiKeySource: "none",
  ...over,
});

export const assistant = (content: unknown[], parent: string | null = null) => ({
  type: "assistant",
  parent_tool_use_id: parent,
  message: { content },
});

export const toolResult = (id: string, content: unknown, isError = false) => ({
  type: "user",
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content }],
  },
});

export const resultMessage = (subtype = "success", isError = false) => ({
  type: "result",
  subtype,
  is_error: isError,
  result: "",
  usage: {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 3,
    cache_creation_input_tokens: 2,
  },
});

/** One Bash gate, then a reply. A cancel ends the turn the way Claude Code does. */
export async function standardTurn(fake: FakeClaude): Promise<void> {
  fake.emit(initMessage());
  fake.emit(
    assistant([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls -la" } }]),
  );
  const { ran, result } = await fake.tool("Bash", { command: "ls -la" }, "t1");
  const denial = result?.behavior === "deny" ? result : undefined;
  fake.emit(toolResult("t1", ran ? "a.txt" : (denial?.message ?? ""), !ran));
  if (denial?.interrupt) {
    fake.emit(resultMessage("error_during_execution", true));
    return;
  }
  fake.emit(assistant([{ type: "text", text: "done" }]));
  fake.emit(resultMessage());
}
