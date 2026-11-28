import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Ctx, invalid, isPerson, type Outcome, ok, UsageError } from "../lib/context.ts";
import { MAX_AGE_DAYS, MAX_SESSIONS } from "../sessions/claude.ts";
import { requireRoot } from "./root.ts";

// Loose, so a later setting in the same file survives a write from this command.
const Config = z.looseObject({ sessions: z.record(z.string(), z.enum(["on", "off"])).default({}) });
type Config = z.infer<typeof Config>;
export type Consent = "on" | "off";

const configPath = (ctx: Ctx) => join(ctx.home, "config.json");

function readConfig(ctx: Ctx): Config {
  let raw: string;
  try {
    raw = readFileSync(configPath(ctx), "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return { sessions: {} };
    throw new ConfigError(`cannot read ${configPath(ctx)}: ${(err as Error).message}`);
  }
  try {
    return Config.parse(JSON.parse(raw));
  } catch (err) {
    throw new ConfigError(`${configPath(ctx)} is not valid: ${(err as Error).message}`);
  }
}

export class ConfigError extends Error {}

/** Consent for one repo. A missing file or key means off; a broken file throws ConfigError. */
export function readConsent(ctx: Ctx, root: string): Consent {
  return readConfig(ctx).sessions[root] ?? "off";
}

export const configFailure = (err: ConfigError): Outcome =>
  invalid({ ok: false, error: err.message }, `baton: ${err.message}. Fix or delete it.`);

const WINDOW = `last ${MAX_SESSIONS} sessions, ${MAX_AGE_DAYS} days`;

export const CONSENT_NOTICE = `Your Claude Code transcripts are private files on this machine. Baton will now read the lines you typed in your last ${MAX_SESSIONS} Claude Code sessions for this repo (${MAX_AGE_DAYS} days at most). It drops tool output and content marked as pasted, redacts secrets, stores none of it, and sends none of it anywhere. It shows these lines only to you in your own terminal, never to an agent. Turn it off with: baton sessions off`;

function setConsent(ctx: Ctx, root: string, state: Consent) {
  const config = readConfig(ctx);
  mkdirSync(ctx.home, { recursive: true });
  // Write then rename, so a crash cannot leave half a file that later reads as invalid.
  const tmp = `${configPath(ctx)}.tmp`;
  writeFileSync(
    tmp,
    `${JSON.stringify({ ...config, sessions: { ...config.sessions, [root]: state } }, null, 2)}\n`,
  );
  renameSync(tmp, configPath(ctx));
}

/** `baton sessions on|off|status`: the person's per-repo consent to read their typed lines. */
export function sessions(ctx: Ctx, sub: string | undefined): Outcome {
  if (sub !== "on" && sub !== "off" && sub !== "status")
    throw new UsageError("usage: baton sessions on|off|status");
  if (sub === "on" && !isPerson(ctx)) {
    return invalid(
      { ok: false, reason: ctx.identity.agent ? "agent-session" : "no-terminal" },
      "baton: only the person can turn session reading on, in their own terminal, not inside an agent session or a script.",
    );
  }
  const root = requireRoot(ctx);
  try {
    if (sub === "status") {
      const state = readConsent(ctx, root);
      return ok({ sessions: state, window: WINDOW }, `session context: ${state} (${WINDOW})`);
    }
    setConsent(ctx, root, sub);
  } catch (err) {
    if (err instanceof ConfigError) return configFailure(err);
    throw err;
  }
  return ok(
    { ok: true, sessions: sub, window: WINDOW },
    sub === "on" ? CONSENT_NOTICE : "baton: session reading is off for this repo",
  );
}
