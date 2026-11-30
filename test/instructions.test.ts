import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadInstructions, scopedContext } from "../src/drivers/instructions";

const dirs: string[] = [];

function tmp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "baton-instr-")));
  dirs.push(dir);
  return dir;
}

function put(dir: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function repo(files: Record<string, string>): string {
  const dir = tmp();
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  put(dir, files);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("instructions: CLAUDE.md chain", () => {
  test("loads root then cwd CLAUDE.md and never a sibling's", () => {
    const dir = repo({
      "CLAUDE.md": "ROOT-RULES",
      "apps/web/CLAUDE.md": "WEB-RULES",
      "apps/mobile/CLAUDE.md": "MOBILE-RULES",
    });
    const { append } = loadInstructions(join(dir, "apps/web"));
    expect(append).toContain("Contents of CLAUDE.md:\nROOT-RULES");
    expect(append).toContain("Contents of apps/web/CLAUDE.md:\nWEB-RULES");
    expect(append).not.toContain("MOBILE-RULES");
    expect(append.indexOf("ROOT-RULES")).toBeLessThan(append.indexOf("WEB-RULES"));
  });

  test("outside a git repo the cwd is the whole chain", () => {
    const dir = tmp();
    put(dir, { "CLAUDE.md": "SOLO" });
    expect(loadInstructions(dir).append).toContain("SOLO");
  });

  test("a repo with no instruction files adds nothing", () => {
    expect(loadInstructions(repo({ "a.txt": "x" })).append).toBe("");
  });
});

describe("instructions: @imports", () => {
  test("follows nested imports and loads a cycle once", () => {
    const dir = repo({
      "CLAUDE.md": "top @docs/a.md",
      "docs/a.md": "A-TEXT @b.md",
      "docs/b.md": "B-TEXT @a.md",
    });
    const { append, skipped } = loadInstructions(dir);
    expect(append.match(/A-TEXT/g)).toHaveLength(1);
    expect(append.match(/B-TEXT/g)).toHaveLength(1);
    expect(skipped).toEqual([]);
  });

  test("rejects an escape, an outside absolute path, a home path and an outside symlink", () => {
    const outside = tmp();
    writeFileSync(join(outside, "secret.md"), "SECRET");
    const dir = repo({
      "CLAUDE.md": `@../outside.md @${join(outside, "secret.md")} @~/x.md @link.md`,
    });
    symlinkSync(join(outside, "secret.md"), join(dir, "link.md"));
    const { append, skipped } = loadInstructions(dir);
    expect(append).not.toContain("SECRET");
    expect(skipped.map((s) => s.path).sort()).toEqual(
      ["../outside.md", join(outside, "secret.md"), "~/x.md", "link.md"].sort(),
    );
  });

  test("ignores imports in code fences, inline code and email addresses", () => {
    const dir = repo({
      "CLAUDE.md": "mail a@b.md and `@code.md`\n```\n@fenced.md\n```\n",
      "code.md": "CODE-SPAN",
      "fenced.md": "FENCED",
      "b.md": "EMAIL",
    });
    const { append } = loadInstructions(dir);
    for (const text of ["CODE-SPAN", "FENCED", "EMAIL"]) expect(append).not.toContain(text);
  });

  test("stops following imports past depth 5", () => {
    const files: Record<string, string> = { "CLAUDE.md": "@d1.md" };
    for (let i = 1; i <= 7; i++) files[`d${i}.md`] = `LEVEL-${i} @d${i + 1}.md`;
    const { append } = loadInstructions(repo(files));
    expect(append).toContain("LEVEL-5");
    expect(append).not.toContain("LEVEL-6");
  });
});

describe("instructions: byte caps", () => {
  test("skips a file over the total cap and records it", () => {
    const big = "x".repeat(30 * 1024);
    const dir = repo({
      "CLAUDE.md": "@a.md @b.md @c.md",
      "a.md": big,
      "b.md": big,
      "c.md": `C-${big}`,
    });
    const { append, skipped } = loadInstructions(dir);
    expect(append).not.toContain("C-xx");
    expect(Buffer.byteLength(append)).toBeLessThanOrEqual(64 * 1024 + 1024);
    expect(skipped).toEqual([{ path: "c.md", reason: "over the total size cap" }]);
  });

  test("skips a single file over the file cap", () => {
    const dir = repo({ "CLAUDE.md": "x".repeat(33 * 1024) });
    const { append, skipped } = loadInstructions(dir);
    expect(append).toBe("");
    expect(skipped).toEqual([{ path: "CLAUDE.md", reason: "over the file size cap" }]);
  });
});

describe("instructions: rules", () => {
  const files = {
    ".claude/rules/always.md": "ALWAYS-RULE",
    ".claude/rules/list.md": '---\npaths:\n  - "src/**/*.ts"\n  - lib/*.ts\n---\nLIST-BODY',
    ".claude/rules/inline.md": '---\npaths: ["docs/**"]\n---\nINLINE-BODY',
    ".claude/rules/comma.md": "---\npaths: a/*.go, b/*.go\n---\nCOMMA-BODY",
  };

  test("appends unscoped rules, and only points to scoped ones", () => {
    const { append, scoped } = loadInstructions(repo(files));
    expect(append).toContain("ALWAYS-RULE");
    for (const body of ["LIST-BODY", "INLINE-BODY", "COMMA-BODY", "---"])
      expect(append).not.toContain(body);
    expect(append).toContain("- src/**/*.ts, lib/*.ts -> .claude/rules/list.md");
    expect(scoped.map((r) => r.globs)).toEqual([
      ["a/*.go", "b/*.go"],
      ["docs/**"],
      ["src/**/*.ts", "lib/*.ts"],
    ]);
  });

  describe("scoped rules in odd frontmatter stay scoped", () => {
    const bom = String.fromCharCode(0xfeff);
    const cases: Record<string, string> = {
      bom: `${bom}---\npaths:\n  - a/*.ts\n---\nBODY`,
      "blank line in the list": "---\npaths:\n\n  - a/*.ts\n---\nBODY",
      "comment in the list": "---\npaths:\n  # why\n  - a/*.ts\n---\nBODY",
      "blank lines before the opening ---": "\n\n---\npaths:\n  - a/*.ts\n---\nBODY",
      "quoted key": '---\n"paths":\n  - a/*.ts\n---\nBODY',
    };
    for (const [name, text] of Object.entries(cases)) {
      test(name, () => {
        const { append, scoped, skipped } = loadInstructions(repo({ ".claude/rules/r.md": text }));
        expect(append).not.toContain("BODY");
        expect(append).not.toContain("---");
        expect(skipped).toEqual([]);
        expect(scoped).toEqual([{ file: ".claude/rules/r.md", globs: ["a/*.ts"], body: "BODY" }]);
      });
    }
  });

  test("skips and records a rule whose frontmatter is unparsable or has no usable paths", () => {
    const dir = repo({
      ".claude/rules/bad-yaml.md": "---\npaths: [unclosed\n---\nBAD-YAML",
      ".claude/rules/empty.md": "---\npaths:\n---\nEMPTY-PATHS",
      ".claude/rules/number.md": "---\npaths:\n  - 3\n---\nNUMBER-PATHS",
      ".claude/rules/open.md": "---\npaths:\n  - a/*.ts\nOPEN-BODY",
      ".claude/rules/free.md": "---\ndescription: x\n---\nFREE-BODY",
    });
    const { append, scoped, skipped } = loadInstructions(dir);
    for (const text of ["BAD-YAML", "EMPTY-PATHS", "NUMBER-PATHS", "OPEN-BODY", "paths:"])
      expect(append).not.toContain(text);
    expect(append).toContain("Contents of .claude/rules/free.md:\nFREE-BODY");
    expect(scoped).toEqual([]);
    expect(skipped.map((k) => k.path).sort()).toEqual([
      ".claude/rules/bad-yaml.md",
      ".claude/rules/empty.md",
      ".claude/rules/number.md",
      ".claude/rules/open.md",
    ]);
  });

  test("skips a rule symlinked outside the repo", () => {
    const outside = tmp();
    writeFileSync(join(outside, "x.md"), "LEAK");
    const dir = repo({ "CLAUDE.md": "hi" });
    mkdirSync(join(dir, ".claude/rules"), { recursive: true });
    symlinkSync(join(outside, "x.md"), join(dir, ".claude/rules/x.md"));
    const { append, skipped } = loadInstructions(dir);
    expect(append).not.toContain("LEAK");
    expect(skipped).toEqual([{ path: ".claude/rules/x.md", reason: "resolves outside the repo" }]);
  });

  test("scopedContext returns a rule once, on a matching path only", () => {
    const { scoped, root } = loadInstructions(repo(files));
    const sent = new Set<string>();
    expect(scopedContext(scoped, root, join(root, "README.md"), sent)).toBeUndefined();
    expect(scopedContext(scoped, root, "/etc/passwd", sent)).toBeUndefined();
    const first = scopedContext(scoped, root, join(root, "src/deep/a.ts"), sent);
    expect(first).toBe("Contents of .claude/rules/list.md:\nLIST-BODY");
    expect(scopedContext(scoped, root, join(root, "src/b.ts"), sent)).toBeUndefined();
    expect(scopedContext(scoped, root, "docs/x.md", sent)).toContain("INLINE-BODY");
  });

  test("scopedContext matches a new file reached through a symlink to the repo", () => {
    const { scoped, root } = loadInstructions(repo(files));
    const link = join(tmp(), "link");
    symlinkSync(root, link);
    const context = scopedContext(scoped, root, join(link, "src/new.ts"), new Set());
    expect(context).toBe("Contents of .claude/rules/list.md:\nLIST-BODY");
  });
});
