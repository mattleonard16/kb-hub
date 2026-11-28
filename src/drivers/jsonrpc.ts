import { z } from "zod";

export type RequestId = string | number;

export type PeerHandlers = {
  onRequest(id: RequestId, method: string, params: unknown): void;
  onNotification(method: string, params: unknown): void;
  onProtocolError(error: Error): void;
  onExit(code: number | null): void;
};

export type PeerOptions = {
  command: string[];
  cwd: string;
  env?: Record<string, string>;
  requestTimeoutMs?: number;
  /** Time between SIGTERM and SIGKILL in close(). Default 2000. */
  killGraceMs?: number;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_KILL_GRACE_MS = 2000;
const MAX_LINE_CHARS = 8 * 1024 * 1024;
const STDERR_TAIL_BYTES = 2048;

const messageSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    method: z.string().optional(),
    params: z.unknown().optional(),
    result: z.unknown().optional(),
    error: z
      .object({ code: z.number(), message: z.string(), data: z.unknown().optional() })
      .optional(),
  })
  .refine((m) => m.id !== undefined || m.method !== undefined, "message has no id and no method");

type Pending = {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

/** Line-delimited JSON-RPC over the stdin and stdout of one child process. */
export class JsonRpcPeer {
  private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private readonly pending = new Map<RequestId, Pending>();
  private readonly timeoutMs: number;
  private readonly killGraceMs: number;
  private nextId = 1;
  private stderrTail = "";
  private closing: Promise<void> | undefined;
  private exited = false;

  constructor(
    options: PeerOptions,
    private readonly handlers: PeerHandlers,
  ) {
    this.timeoutMs = options.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    try {
      this.proc = Bun.spawn(options.command, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Cannot start "${options.command.join(" ")}": ${reason}`);
    }
    void this.pump(this.proc.stdout);
    void this.drainStderr(this.proc.stderr);
    void this.proc.exited.then((code) => this.handleExit(code));
  }

  get pid(): number {
    return this.proc.pid;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  request(method: string, params?: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const unavailable = this.unavailable();
      if (unavailable) {
        reject(new Error(`Cannot send "${method}": ${unavailable}`));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, params });
  }

  respond(id: RequestId, result: unknown): void {
    this.write({ id, result });
  }

  respondError(id: RequestId, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  close(): Promise<void> {
    this.closing ??= this.shutDown();
    return this.closing;
  }

  private async shutDown(): Promise<void> {
    if (this.exited) return;
    this.signalGroup("SIGTERM");
    let grace: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      grace = setTimeout(() => resolve("timeout"), this.killGraceMs);
    });
    const winner = await Promise.race([this.proc.exited, timedOut]);
    clearTimeout(grace);
    if (winner === "timeout") this.signalGroup("SIGKILL");
    await this.proc.exited;
  }

  // Vendor launchers can be shell wrappers. The child leads its own process group (spawned
  // detached), so one signal reaches the wrapper and the real binary, and no other process.
  private signalGroup(signal: "SIGTERM" | "SIGKILL"): void {
    try {
      process.kill(-this.proc.pid, signal);
    } catch {
      this.proc.kill(signal);
    }
  }

  private unavailable(): string | undefined {
    if (this.closing) return "the peer is closed";
    if (this.exited) return "the peer has exited";
    return undefined;
  }

  private write(message: object): void {
    const unavailable = this.unavailable();
    if (unavailable) throw new Error(`Cannot write to peer: ${unavailable}`);
    this.proc.stdin.write(`${JSON.stringify(message)}\n`);
    this.proc.stdin.flush();
  }

  private async pump(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    // While true, the bytes up to the next newline belong to a line already dropped.
    let dropping = false;
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (dropping) dropping = false;
        else if (line.length > MAX_LINE_CHARS) this.reportOversize();
        else if (line) this.handleLine(line);
        newline = buffer.indexOf("\n");
      }
      if (buffer.length > MAX_LINE_CHARS) {
        if (!dropping) this.reportOversize();
        dropping = true;
        buffer = "";
      }
    }
    if (buffer.trim() && !this.closing) {
      this.handlers.onProtocolError(
        new Error(`Peer output ended with a partial line: ${buffer.trim().slice(0, 200)}`),
      );
    }
  }

  /** One huge message (say, a command's whole output) must not end the session. */
  private reportOversize(): void {
    this.handlers.onProtocolError(
      new Error(
        `Baton dropped one message from the agent: it was over ${MAX_LINE_CHARS} characters. If the agent waits on it, cancel the turn.`,
      ),
    );
  }

  private async drainStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      this.stderrTail = (this.stderrTail + decoder.decode(chunk, { stream: true })).slice(
        -STDERR_TAIL_BYTES,
      );
    }
  }

  private handleLine(line: string): void {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      this.handlers.onProtocolError(
        new Error(`Malformed JSON line from peer: ${line.slice(0, 200)}`),
      );
      return;
    }
    const parsed = messageSchema.safeParse(json);
    if (!parsed.success) {
      this.handlers.onProtocolError(
        new Error(
          `Unexpected message from peer (${parsed.error.issues[0]?.message}): ${line.slice(0, 200)}`,
        ),
      );
      return;
    }
    const { id, method, params, result, error } = parsed.data;
    if (method !== undefined) {
      if (id !== undefined) this.handlers.onRequest(id, method, params);
      else this.handlers.onNotification(method, params);
      return;
    }
    this.settle(id as RequestId, result, error);
  }

  private settle(id: RequestId, result: unknown, error?: { code: number; message: string }): void {
    const entry = this.pending.get(id);
    if (!entry) {
      this.handlers.onProtocolError(new Error(`Response for unknown request id ${id}`));
      return;
    }
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (error)
      entry.reject(new Error(`"${entry.method}" failed (${error.code}): ${error.message}`));
    else entry.resolve(result);
  }

  private handleExit(code: number | null): void {
    this.exited = true;
    const tail = this.stderrTail.trim();
    const detail = tail ? `: ${tail.slice(-300)}` : "";
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(
        new Error(`Peer exited (code ${code}) before answering "${entry.method}"${detail}`),
      );
      this.pending.delete(id);
    }
    if (!this.closing) this.handlers.onExit(code);
  }
}
