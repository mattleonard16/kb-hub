/**
 * Who is running this command, from harness environment signals only.
 * A value an agent types is never trusted, so there is no flag to set any of this.
 */
export type Vendor = "claude-code" | "codex" | "unknown";

export type Identity = {
  vendor: Vendor;
  model: string;
  session_id: string;
  cli_version: string | null;
  /** True when a harness signal says an agent (not the person) is running the command. */
  agent: boolean;
};

export const UNKNOWN = "unknown";

type Env = Record<string, string | undefined>;

const nonEmpty = (v: string | undefined): string | undefined => (v?.trim() ? v.trim() : undefined);

export function detectIdentity(env: Env = process.env): Identity {
  // Codex is checked first. A Claude Code session that starts Codex passes its own variables
  // down, so both signals are present and Codex is the one running the command. The reverse
  // (Codex starts Claude Code) looks the same in the env and is recorded as Codex.
  // Names confirmed in codex-cli 0.172.0 sessions: CODEX_THREAD_ID (= CODEX_SESSION_ID),
  // CODEX_VERSION and CODEX_SANDBOX. The model is not in the env.
  const codexSession = nonEmpty(env.CODEX_THREAD_ID) ?? nonEmpty(env.CODEX_SESSION_ID);
  if (codexSession || nonEmpty(env.CODEX_SANDBOX)) {
    return {
      vendor: "codex",
      model: UNKNOWN,
      session_id: codexSession ?? UNKNOWN,
      cli_version: nonEmpty(env.CODEX_VERSION) ?? null,
      agent: true,
    };
  }
  if (env.CLAUDECODE === "1" || nonEmpty(env.CLAUDE_CODE_SESSION_ID)) {
    return {
      vendor: "claude-code",
      model: nonEmpty(env.ANTHROPIC_MODEL) ?? UNKNOWN,
      session_id: nonEmpty(env.CLAUDE_CODE_SESSION_ID) ?? UNKNOWN,
      cli_version: nonEmpty(env.CLAUDE_CODE_VERSION) ?? null,
      agent: true,
    };
  }
  return {
    vendor: "unknown",
    model: UNKNOWN,
    session_id: UNKNOWN,
    cli_version: null,
    agent: false,
  };
}
