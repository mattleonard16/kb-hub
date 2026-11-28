import { z } from "zod";
import { JsonRpcPeer, type RequestId } from "./jsonrpc";
import type {
  AgentEvent,
  AgentEventListener,
  AgentSession,
  ApprovalKind,
  TokenUsage,
} from "./types";

export type CodexOptions = {
  cwd: string;
  /** Default "codex". */
  binary?: string;
  /** Default ["app-server"]. */
  args?: string[];
  env?: Record<string, string>;
  /** Resume this thread instead of starting a new one. */
  resumeThreadId?: string;
  /** Sent only when set. Codex uses its own config otherwise. */
  model?: string;
  approvalPolicy?: string;
  sandbox?: string;
  requestTimeoutMs?: number;
  killGraceMs?: number;
};

// The generated types also allow two amendment decisions (an exec-policy or network-policy
// amendment). They need parameters, so they are not offered yet.
const APPROVAL_OPTIONS = ["accept", "acceptForSession", "decline", "cancel"];
const METHOD_NOT_FOUND = -32601;

const initializeResult = z.object({ userAgent: z.string() }).loose();
const threadResult = z
  .object({
    thread: z.object({ id: z.string() }).loose(),
    model: z.string().optional(),
    approvalsReviewer: z.string().optional(),
  })
  .loose();
const autoReviewNotification = z
  .object({ review: z.object({ status: z.string() }).loose() })
  .loose();
const turnResult = z.object({ turn: z.object({ id: z.string() }).loose() }).loose();
const turnNotification = z
  .object({
    turn: z.object({
      id: z.string(),
      status: z.string().optional(),
      error: z.object({ message: z.string() }).loose().nullish(),
    }),
  })
  .loose();
const itemNotification = z.object({ item: z.object({ type: z.string() }).loose() }).loose();
const messageItem = z.object({ text: z.string() }).loose();
const commandItem = z.object({ command: z.string(), exitCode: z.number().nullish() }).loose();
const fileItem = z.object({ changes: z.array(z.object({ path: z.string() }).loose()) }).loose();
const usageNotification = z
  .object({
    tokenUsage: z.object({
      last: z
        .object({ inputTokens: z.number(), outputTokens: z.number(), totalTokens: z.number() })
        .loose(),
    }),
  })
  .loose();
const errorNotification = z
  .object({ error: z.object({ message: z.string() }).loose(), willRetry: z.boolean().optional() })
  .loose();
const resolvedNotification = z.object({ requestId: z.union([z.string(), z.number()]) }).loose();
const approvalParams = z
  .object({
    command: z.string().nullish(),
    reason: z.string().nullish(),
    grantRoot: z.string().nullish(),
  })
  .loose();

type PendingApproval = { id: RequestId; kind: ApprovalKind };

/** JSON-RPC ids keep their type: number 900 and string "900" are different requests. */
const approvalKey = (id: RequestId): string => JSON.stringify(id);

export class CodexSession implements AgentSession {
  readonly vendor = "codex" as const;
  private readonly listeners = new Set<AgentEventListener>();
  private readonly approvals = new Map<string, PendingApproval>();
  private peer: JsonRpcPeer | undefined;
  private threadId: string | undefined;
  private userAgent: string | undefined;
  private turnId: string | undefined;
  private usage: TokenUsage | undefined;

  constructor(private readonly options: CodexOptions) {}

  get pid(): number | undefined {
    return this.peer?.pid;
  }

  get serverUserAgent(): string | undefined {
    return this.userAgent;
  }

  get sessionId(): string | undefined {
    return this.threadId;
  }

  onEvent(listener: AgentEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.peer) throw new Error("Session already started");
    const {
      binary = "codex",
      args = ["app-server"],
      cwd,
      env,
      requestTimeoutMs,
      killGraceMs,
    } = this.options;
    const peer = new JsonRpcPeer(
      { command: [binary, ...args], cwd, env, requestTimeoutMs, killGraceMs },
      {
        onRequest: (id, method, params) => this.onServerRequest(id, method, params),
        onNotification: (method, params) => this.onNotification(method, params),
        onProtocolError: (error) => this.emit({ type: "error", message: error.message }),
        onExit: (code) => {
          this.clearApprovals("codex exited");
          this.emit({ type: "error", message: `codex exited unexpectedly (code ${code})` });
        },
      },
    );
    this.peer = peer;
    try {
      await this.handshake(peer);
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async send(prompt: string): Promise<void> {
    const threadId = this.requireThread();
    const result = await this.requirePeer().request("turn/start", {
      threadId,
      input: [{ type: "text", text: prompt, text_elements: [] }],
    });
    this.turnId = turnResult.parse(result).turn.id;
  }

  async answerApproval(id: string, decision: unknown): Promise<void> {
    const pending = this.approvals.get(id);
    if (!pending) throw new Error(`No pending approval with id ${id}`);
    if (pending.kind === "other")
      throw new Error("This request type is not supported yet; Baton cannot answer it");
    this.requirePeer().respond(pending.id, { decision });
    this.approvals.delete(id);
  }

  async interrupt(): Promise<void> {
    if (!this.turnId) throw new Error("No active turn to interrupt");
    await this.requirePeer().request("turn/interrupt", {
      threadId: this.requireThread(),
      turnId: this.turnId,
    });
    this.clearApprovals("turn interrupted");
  }

  async close(): Promise<void> {
    this.clearApprovals("session closed");
    await this.peer?.close();
  }

  private clearApprovals(reason: string, only?: string): void {
    const keys = only === undefined ? [...this.approvals.keys()] : [only];
    for (const key of keys) {
      if (this.approvals.delete(key)) this.emit({ type: "approval-resolved", id: key, reason });
    }
  }

  private async handshake(peer: JsonRpcPeer): Promise<void> {
    const server = initializeResult.parse(
      await peer.request("initialize", {
        clientInfo: { name: "baton", title: "Baton", version: "0.1.0" },
        capabilities: null,
      }),
    );
    this.userAgent = server.userAgent;
    peer.notify("initialized");
    const { model, approvalPolicy, sandbox, cwd, resumeThreadId } = this.options;
    // The person answers every gate, so Codex's own reviewer (approvals_reviewer in the
    // person's config) must not take approvals on a thread Baton drives.
    const overrides = { cwd, model, approvalPolicy, sandbox, approvalsReviewer: "user" };
    const result = resumeThreadId
      ? await peer.request("thread/resume", {
          threadId: resumeThreadId,
          // A long thread's full history would arrive as one message bigger than the line cap.
          excludeTurns: true,
          ...overrides,
        })
      : await peer.request("thread/start", overrides);
    const parsed = threadResult.parse(result);
    if (parsed.approvalsReviewer !== undefined && parsed.approvalsReviewer !== "user") {
      throw new Error(
        `Codex sends approvals on this thread to "${parsed.approvalsReviewer}", not to you. Baton does not run a session where someone else answers your gates.`,
      );
    }
    this.threadId = parsed.thread.id;
    this.emit({
      type: "session-started",
      vendor: "codex",
      sessionId: parsed.thread.id,
      model: parsed.model,
    });
  }

  private onServerRequest(id: RequestId, method: string, params: unknown): void {
    const peer = this.requirePeer();
    const kinds: Record<string, ApprovalKind> = {
      "item/commandExecution/requestApproval": "command",
      "item/fileChange/requestApproval": "patch",
      "item/permissions/requestApproval": "other",
      "item/tool/requestUserInput": "other",
      "mcpServer/elicitation/request": "other",
    };
    const kind = kinds[method];
    if (!kind) {
      peer.respondError(id, METHOD_NOT_FOUND, `Baton does not handle "${method}"`);
      this.emit({ type: "error", message: `Refused unsupported server request "${method}"` });
      return;
    }
    const details = approvalParams.safeParse(params);
    const info = details.success ? details.data : {};
    const summary = info.command ?? info.reason ?? info.grantRoot ?? method;
    const key = approvalKey(id);
    this.approvals.set(key, { id, kind });
    this.emit({
      type: "approval-requested",
      id: key,
      kind,
      summary,
      options: kind === "other" ? [] : APPROVAL_OPTIONS,
      raw: params,
    });
  }

  private onNotification(method: string, params: unknown): void {
    const parsed = this.translate(method, params);
    if (parsed instanceof Error) this.emit({ type: "error", message: parsed.message });
    else for (const event of parsed) this.emit(event);
  }

  private translate(method: string, params: unknown): AgentEvent[] | Error {
    try {
      return this.translateOrThrow(method, params);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return new Error(`Unreadable "${method}" notification: ${reason.slice(0, 300)}`);
    }
  }

  private translateOrThrow(method: string, params: unknown): AgentEvent[] {
    switch (method) {
      case "item/autoApprovalReview/completed": {
        const { status } = autoReviewNotification.parse(params).review;
        return [
          {
            type: "error",
            message: `An approval was answered by Codex's own reviewer, not by you (${status}). Set approvals_reviewer = "user" in your Codex config.`,
          },
        ];
      }
      case "turn/started": {
        const { turn } = turnNotification.parse(params);
        this.turnId = turn.id;
        this.usage = undefined;
        return [{ type: "turn-started", turnId: turn.id }];
      }
      case "item/started":
      case "item/completed":
        return this.translateItem(itemNotification.parse(params).item, method === "item/completed");
      case "thread/tokenUsage/updated":
        {
          const { inputTokens, outputTokens, totalTokens } =
            usageNotification.parse(params).tokenUsage.last;
          this.usage = { inputTokens, outputTokens, totalTokens };
        }
        return [];
      case "serverRequest/resolved": {
        const { requestId } = resolvedNotification.parse(params);
        this.clearApprovals("the server no longer waits for an answer", approvalKey(requestId));
        return [];
      }
      case "turn/completed": {
        const { turn } = turnNotification.parse(params);
        this.turnId = undefined;
        this.clearApprovals("the turn ended");
        const done: AgentEvent = {
          type: "turn-completed",
          turnId: turn.id,
          status: turn.status ?? "unknown",
          usage: this.usage,
        };
        return turn.error ? [{ type: "error", message: turn.error.message }, done] : [done];
      }
      case "error": {
        const { error, willRetry } = errorNotification.parse(params);
        return [
          { type: "error", message: willRetry ? `${error.message} (retrying)` : error.message },
        ];
      }
      default:
        return [];
    }
  }

  private translateItem(item: { type: string }, finished: boolean): AgentEvent[] {
    if (item.type === "agentMessage") {
      return finished ? [{ type: "agent-message", text: messageItem.parse(item).text }] : [];
    }
    if (item.type === "commandExecution") {
      const { command, exitCode } = commandItem.parse(item);
      return [{ type: "command", command, finished, ...(exitCode == null ? {} : { exitCode }) }];
    }
    if (item.type === "fileChange" && finished) {
      return [{ type: "file-change", paths: fileItem.parse(item).changes.map((c) => c.path) }];
    }
    return [];
  }

  private emit(event: AgentEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.reportListenerFailure(listener, error);
      }
    }
  }

  // One bad listener must not stop the reader. The others hear about it; the failing one does not.
  private reportListenerFailure(failed: AgentEventListener, error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    const report: AgentEvent = { type: "error", message: `Event listener threw: ${reason}` };
    for (const listener of [...this.listeners]) {
      if (listener === failed) continue;
      try {
        listener(report);
      } catch (second) {
        console.error("baton: an event listener threw while handling a listener failure", second);
      }
    }
  }

  private requirePeer(): JsonRpcPeer {
    if (!this.peer) throw new Error("Session not started");
    return this.peer;
  }

  private requireThread(): string {
    if (!this.threadId) throw new Error("Session not started");
    return this.threadId;
  }
}
