export type Vendor = "codex" | "claude";

/** "tool": any other tool call the person can approve or deny. "other": a request the driver cannot answer. */
export type ApprovalKind = "command" | "patch" | "tool" | "other";

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

export type AgentEvent =
  | { type: "session-started"; vendor: Vendor; sessionId: string; model?: string }
  | { type: "turn-started"; turnId: string }
  | { type: "agent-message"; text: string }
  | { type: "command"; command: string; finished: boolean; exitCode?: number }
  | { type: "file-change"; paths: string[] }
  | {
      type: "approval-requested";
      id: string;
      kind: ApprovalKind;
      summary: string;
      /** The vendor's own decision values for this request, unchanged. */
      options: unknown[];
      /** The vendor's request parameters, unchanged. */
      raw: unknown;
      /** The vendor asks that one stray key press must not approve this request. */
      confirm?: boolean;
    }
  | {
      type: "approval-resolved";
      id: string;
      /** Why the request can no longer be answered. Not sent when the person answers it. */
      reason: string;
    }
  | { type: "turn-completed"; turnId: string; status: string; usage?: TokenUsage }
  | { type: "error"; message: string }
  /** Something the person should know that does not fail the turn. */
  | { type: "notice"; message: string };

export type AgentEventListener = (event: AgentEvent) => void;

export interface AgentSession {
  readonly vendor: Vendor;
  /**
   * Spawns the vendor process and opens a session. Rejects when the session would let something
   * other than the person answer its gates. session-started arrives once the vendor reports the
   * session id and model (Codex: during start; Claude Code: at the first turn).
   */
  start(): Promise<void>;
  /** Starts one turn. Resolves when the vendor accepts it; progress arrives as events. */
  send(prompt: string): Promise<void>;
  /** Returns a function that removes the listener. */
  onEvent(listener: AgentEventListener): () => void;
  /**
   * Answers an approval-requested event with one of the vendor's own decision values from the
   * event. Rejects for an unknown, cleared or already answered id, and for kind "other" (the
   * driver cannot answer those correctly yet). The driver never answers on its own.
   */
  answerApproval(id: string, decision: unknown): Promise<void>;
  /** Stops the active turn. */
  interrupt(): Promise<void>;
  /** Kills the child process this session spawned. */
  close(): Promise<void>;
}
