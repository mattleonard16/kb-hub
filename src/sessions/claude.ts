import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { Ctx } from "../lib/context.ts";
import { sanitize } from "../lib/sanitize.ts";

export const MAX_SESSIONS = 5;
export const MAX_AGE_DAYS = 7;
const MAX_TEXT = 240;

export type TypedLine = { session: string; at: string; text: string };
export type TypedLines = { lines: TypedLine[]; sessionsRead: number; skipped: number };

const flag = z.boolean().nullish();
const UserRecord = z.looseObject({
  type: z.literal("user"),
  isSidechain: flag,
  isMeta: flag,
  isCompactSummary: flag,
  timestamp: z.string().optional(),
  message: z.looseObject({
    content: z.union([
      z.string(),
      z.array(z.looseObject({ type: z.string(), text: z.string().optional() })),
    ]),
  }),
});
type UserRecord = z.infer<typeof UserRecord>;

/** Claude Code names a project directory after its root, every non-alphanumeric character as "-". */
export const encodeRoot = (root: string) => root.replace(/[^A-Za-z0-9]/g, "-");

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const PASTED = /<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g;
const WRAPPER_PREFIXES = [
  "<",
  "Caveat:",
  "[Request interrupted",
  "This session is being continued",
];

function typedText(rec: UserRecord): string | null {
  if (rec.isSidechain || rec.isMeta || rec.isCompactSummary) return null;
  const { content } = rec.message;
  let raw: string;
  if (typeof content === "string") raw = content;
  else if (content.some((b) => b.type === "tool_result")) return null;
  else raw = content.flatMap((b) => (b.type === "text" && b.text ? [b.text] : [])).join("\n");

  const text = raw.replace(SYSTEM_REMINDER, "").replace(PASTED, "").trim();
  if (!text || WRAPPER_PREFIXES.some((p) => text.startsWith(p))) return null;
  const clean = sanitize(text).replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, MAX_TEXT) : null;
}

/** Streams one transcript; never holds the whole file. */
async function readFileLines(path: string, session: string, mtime: string, out: TypedLines) {
  const rl = createInterface({
    input: createReadStream(path, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    // Tool results are also "user" records and are the largest lines; drop them before parsing.
    if (!line.includes('"type":"user"') || line.includes('"type":"tool_result"')) continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      out.skipped++;
      continue;
    }
    const parsed = UserRecord.safeParse(json);
    if (!parsed.success) {
      if ((json as { type?: unknown } | null)?.type === "user") out.skipped++;
      continue;
    }
    const text = typedText(parsed.data);
    const stamp = parsed.data.timestamp;
    const at = stamp && !Number.isNaN(Date.parse(stamp)) ? stamp : mtime;
    if (text) out.lines.push({ session, at, text });
  }
}

/**
 * The lines the person typed in their recent Claude Code sessions for one repo. Reads one
 * transcript directory, stores nothing, and drops pasted content and tool output.
 */
export async function recentTypedLines(ctx: Ctx, root: string): Promise<TypedLines> {
  const out: TypedLines = { lines: [], sessionsRead: 0, skipped: 0 };
  const claudeDir =
    ctx.env.CLAUDE_CONFIG_DIR || (ctx.env.HOME ? join(ctx.env.HOME, ".claude") : "");
  // A relative path would resolve inside the repo, where a committed file could pose as a transcript.
  if (!isAbsolute(claudeDir)) return out;
  const dir = join(claudeDir, "projects", encodeRoot(root));
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl"));
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return out;
    throw err;
  }
  const cutoff = ctx.now().getTime() - MAX_AGE_DAYS * 86_400_000;
  const files = (
    await Promise.all(names.map(async (n) => ({ n, mtime: (await stat(join(dir, n))).mtime })))
  )
    .filter((f) => f.mtime.getTime() >= cutoff)
    .sort((a, b) => b.mtime.getTime() - a.mtime.getTime())
    .slice(0, MAX_SESSIONS);
  for (const f of files) {
    await readFileLines(join(dir, f.n), f.n.slice(0, 8), f.mtime.toISOString(), out);
    out.sessionsRead++;
  }
  out.lines.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return out;
}
