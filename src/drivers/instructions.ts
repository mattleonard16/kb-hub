import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { repoRoot } from "../lib/git";
import { errorText } from "./events";

// A file past a cap is skipped and recorded, never cut: half an instruction file misleads.
const FILE_CAP_BYTES = 32 * 1024;
const TOTAL_CAP_BYTES = 64 * 1024;
const MAX_IMPORT_DEPTH = 5;
const HEADER =
  "These are the project's instruction files. Baton loaded them for you, because this session reads no Claude Code settings files.";

export type ScopedRule = { file: string; globs: string[]; body: string };
export type Skip = { path: string; reason: string };
export type Instructions = {
  /** Text for the system prompt. Empty when there is nothing to add. */
  append: string;
  /** Rules with `paths:`. Their text goes out through scopedContext, not the system prompt. */
  scoped: ScopedRule[];
  skipped: Skip[];
  /** The real git root (or cwd), the base of every rule glob. */
  root: string;
};

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const realOrUndefined = (path: string): string | undefined => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

/** `@path` tokens outside code fences and inline code. An email such as a@b.com is not one. */
function importsOf(text: string): string[] {
  let fence: string | undefined;
  const prose: string[] = [];
  for (const line of text.split("\n")) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]?.[0];
    if (mark) fence = fence === undefined ? mark : fence === mark ? undefined : fence;
    else if (fence === undefined) prose.push(line.replace(/`[^`]*`/g, ""));
  }
  const tokens = [...prose.join("\n").matchAll(/(?<![\w@])@(\S+)/g)];
  return tokens.map((m) => (m[1] ?? "").replace(/[.,;:!?)\]'"]+$/, "")).filter(Boolean);
}

const splitGlobs = (s: string): string[] =>
  s
    .split(/,(?![^{]*\})/)
    .map((g) => g.trim())
    .filter(Boolean);

type ParsedRule = { globs: string[]; body: string } | { error: string };

/** The globs of a `paths` value (a string or an array of strings), or undefined if it is neither. */
function globsOf(value: unknown): string[] | undefined {
  if (typeof value === "string") return splitGlobs(value);
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) return undefined;
  return value.map((v) => v.trim()).filter(Boolean);
}

/**
 * Splits YAML frontmatter from the body. Fails closed: frontmatter that does not parse, or a
 * `paths` key without a usable glob, is an error, so a scoped rule never lands unscoped.
 */
function parseRule(raw: string): ParsedRule {
  const unbommed = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const text = unbommed.replace(/^(?:[ \t]*\r?\n)+/, "");
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) {
    if (/^---[ \t]*\r?\n/.test(text)) return { error: "frontmatter is not closed" };
    return { globs: [], body: text };
  }
  const body = text.slice(match[0].length);
  let data: unknown;
  try {
    data = Bun.YAML.parse(match[1] ?? "");
  } catch (error) {
    return { error: `frontmatter does not parse: ${errorText(error)}`.slice(0, 200) };
  }
  if (data === null || data === undefined) return { globs: [], body };
  if (typeof data !== "object" || Array.isArray(data))
    return { error: "frontmatter is not a mapping" };
  if (!("paths" in data)) return { globs: [], body };
  const globs = globsOf(data.paths);
  if (!globs?.length) return { error: "paths has no globs" };
  return { globs, body };
}

function ruleFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))
      .flatMap((e) => {
        if (e.isDirectory()) return ruleFiles(join(dir, e.name));
        return (e.isFile() || e.isSymbolicLink()) && e.name.endsWith(".md")
          ? [join(dir, e.name)]
          : [];
      });
  } catch {
    return [];
  }
}

/**
 * Reads the project's CLAUDE.md chain (git root down to cwd), their @imports and
 * .claude/rules, in memory only. Every file must resolve inside the git root.
 * Never throws: a file that cannot be read is skipped and recorded.
 */
export function loadInstructions(cwd: string): Instructions {
  const skipped: Skip[] = [];
  const sections: string[] = [];
  const scoped: ScopedRule[] = [];
  const seen = new Set<string>();
  let used = 0;

  const cwdReal = realOrUndefined(cwd) ?? resolve(cwd);
  const top = repoRoot(cwdReal);
  const topReal = top ? realOrUndefined(top) : undefined;
  const root = topReal && inside(topReal, cwdReal) ? topReal : cwdReal;
  const skip = (path: string, reason: string) => skipped.push({ path, reason });

  /** The real path of a target inside the root, or undefined (missing files are silent). */
  const contain = (target: string, label: string): string | undefined => {
    if (!inside(root, resolve(target))) return void skip(label, "outside the repo");
    const real = realOrUndefined(target);
    if (!real) return undefined;
    if (!inside(root, real)) return void skip(label, "resolves outside the repo");
    return real;
  };

  const read = (file: string): string | undefined => {
    const label = relative(root, file);
    try {
      const stat = statSync(file);
      if (!stat.isFile()) return undefined;
      if (stat.size > FILE_CAP_BYTES) return void skip(label, "over the file size cap");
      const text = readFileSync(file, "utf8");
      const bytes = Buffer.byteLength(text);
      if (bytes > FILE_CAP_BYTES) return void skip(label, "over the file size cap");
      if (used + bytes > TOTAL_CAP_BYTES) return void skip(label, "over the total size cap");
      used += bytes;
      return text;
    } catch (error) {
      return void skip(label, `unreadable: ${errorText(error)}`);
    }
  };

  const addFile = (file: string, label: string, depth: number): void => {
    const real = contain(file, label);
    if (!real || seen.has(real)) return;
    seen.add(real);
    const text = read(real);
    if (text === undefined) return;
    sections.push(`Contents of ${relative(root, real)}:\n${text.trim()}`);
    if (depth >= MAX_IMPORT_DEPTH) return;
    for (const token of importsOf(text)) {
      if (token.startsWith("~")) skip(token, "home paths are not followed");
      else addFile(resolve(dirname(real), token), token, depth + 1);
    }
  };

  const chain = relative(root, cwdReal).split(sep).filter(Boolean);
  for (let i = 0; i <= chain.length; i++) {
    const file = join(root, ...chain.slice(0, i), "CLAUDE.md");
    addFile(file, relative(root, file), 0);
  }

  for (const file of ruleFiles(join(root, ".claude", "rules"))) {
    const real = contain(file, relative(root, file));
    if (!real || seen.has(real)) continue;
    seen.add(real);
    const text = read(real);
    if (text === undefined) continue;
    const rule = parseRule(text);
    const name = relative(root, real);
    if ("error" in rule) {
      skip(name, rule.error);
      continue;
    }
    const { globs, body } = rule;
    if (globs.length) scoped.push({ file: name, globs, body: body.trim() });
    else sections.push(`Contents of ${name}:\n${body.trim()}`);
  }

  if (scoped.length) {
    const pointers = scoped.map((r) => `- ${r.globs.join(", ")} -> ${r.file}`);
    sections.push(["These rules apply when you work on matching paths:", ...pointers].join("\n"));
  }
  return {
    append: sections.length ? [HEADER, ...sections].join("\n\n") : "",
    scoped,
    skipped,
    root,
  };
}

/** The real path, through the parent for a file not written yet: rule globs match real paths. */
function realTarget(path: string): string {
  const real = realOrUndefined(path);
  if (real) return real;
  const parent = dirname(path);
  return parent === path ? path : join(realTarget(parent), basename(path));
}

/**
 * The text of each scoped rule that matches `path` and was not sent yet, or undefined.
 * Marks the rules it returns as sent.
 */
export function scopedContext(
  rules: ScopedRule[],
  root: string,
  path: string,
  sent: Set<string>,
): string | undefined {
  const target = realTarget(resolve(root, path));
  const rel = relative(root, target);
  if (rel === "" || !inside(root, target)) return undefined;
  const hits = rules.filter(
    (r) => !sent.has(r.file) && r.globs.some((g) => new Bun.Glob(g).match(rel)),
  );
  for (const r of hits) sent.add(r.file);
  return hits.length
    ? hits.map((r) => `Contents of ${r.file}:\n${r.body}`).join("\n\n")
    : undefined;
}
