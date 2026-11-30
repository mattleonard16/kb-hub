import { ClaudeSession } from "../drivers/claude.ts";
import { CodexSession } from "../drivers/codex.ts";
import type { AgentSession, Vendor } from "../drivers/types.ts";
import { type Ctx, UsageError } from "../lib/context.ts";
import type { Vendor as LedgerVendor } from "../lib/identity.ts";

export type Driver = "codex" | "claude";

export type SessionStart = {
  cwd: string;
  env: Record<string, string>;
  resume?: string | undefined;
};

export function parseDriver(value: string | undefined): Driver {
  if (value === undefined || value === "codex") return "codex";
  if (value === "claude") return "claude";
  throw new UsageError("--driver must be claude or codex");
}

export function ledgerVendor(vendor: Vendor): LedgerVendor {
  return vendor === "claude" ? "claude-code" : "codex";
}

function startCommand(ctx: Ctx): { binary?: string; args?: string[] } {
  const parts = ctx.env.BATON_CODEX_CMD?.split(" ").filter(Boolean);
  return parts?.length ? { binary: parts[0] as string, args: parts.slice(1) } : {};
}

export function definedEnv(ctx: Ctx): Record<string, string> {
  return Object.fromEntries(
    Object.entries(ctx.env).filter((e): e is [string, string] => e[1] !== undefined),
  );
}

/** The real driver for a run, or why it cannot start. */
export function openDriver(ctx: Ctx, driver: Driver, start: SessionStart): AgentSession | string {
  if (driver === "codex")
    return new CodexSession({ ...start, resumeThreadId: start.resume, ...startCommand(ctx) });
  const executable = Bun.which("claude", { PATH: ctx.env.PATH ?? "" });
  if (!executable)
    return "cannot find claude on PATH. Install Claude Code and sign in with claude.";
  return new ClaudeSession({ ...start, executable, resumeSessionId: start.resume });
}
