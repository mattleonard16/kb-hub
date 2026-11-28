import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { encodeRoot } from "../src/sessions/claude.ts";
import { CLAUDE_ENV, CODEX_ENV, ctxFor, tempDir, tempRepo } from "./helpers.ts";

const NOW = Date.parse("2026-11-27T12:00:00Z");
const DAY = 86_400_000;

type Rec = Record<string, unknown>;
const user = (content: unknown, extra: Rec = {}): Rec => ({
  type: "user",
  timestamp: "2026-11-26T10:00:00.000Z",
  message: { role: "user", content },
  ...extra,
});

function setup() {
  const repo = realpathSync(tempRepo());
  const claude = tempDir("baton-claude-");
  const home = tempDir("baton-home-");
  const env = { CLAUDE_CONFIG_DIR: claude };
  const projectDir = (root = repo) => {
    const dir = join(claude, "projects", encodeRoot(root));
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const transcript = (name: string, recs: Rec[], ageDays = 1, root = repo) => {
    const path = join(projectDir(root), name);
    writeFileSync(path, `${recs.map((r) => JSON.stringify(r)).join("\n")}\n`);
    const t = new Date(NOW - ageDays * DAY);
    utimesSync(path, t, t);
  };
  const person = () => ctxFor(repo, env, home);
  const cli = (args: string[], ctx = person()) => run(args, ctx);
  return { repo, claude, home, env, transcript, person, cli };
}

describe("baton sessions and start", () => {
  test("consent is off by default and the card does not include typed lines", async () => {
    const s = setup();
    s.transcript("aaaaaaaa-1.jsonl", [user("fix the flaky login test")]);
    const out = await s.cli(["start"]);
    expect(out.code).toBe(0);
    expect(out.text).toContain("session context is off (turn on with: baton sessions on)");
    expect(out.text).not.toContain("flaky login");
    expect((await s.cli(["sessions", "status"])).text).toContain("off");
  });

  test("with consent off the transcript directory is never read", async () => {
    const s = setup();
    s.transcript("aaaaaaaa-1.jsonl", [user("MARKER-LINE-123")]);
    const out = await s.cli(["start", "--json"]);
    expect(JSON.stringify(out.data)).not.toContain("MARKER-LINE-123");
    expect((out.data as { sessionsRead: number }).sessionsRead).toBe(0);
  });

  test("an agent session cannot turn session reading on, and neither can a session with no terminal", async () => {
    const s = setup();
    const agent = await s.cli(
      ["sessions", "on"],
      ctxFor(s.repo, { ...CLAUDE_ENV, ...s.env }, s.home),
    );
    expect(agent.code).toBe(1);
    expect(agent.text).toContain("only the person");
    const noTty = await s.cli(["sessions", "on"], ctxFor(s.repo, s.env, s.home, false));
    expect(noTty.code).toBe(1);
    expect((await s.cli(["sessions", "status"])).text).toContain("off");
  });

  test("the person can turn it on and the card then shows typed lines with date and session", async () => {
    const s = setup();
    s.transcript("abcdef12-xyz.jsonl", [user("add a retry to the importer")]);
    const on = await s.cli(["sessions", "on"]);
    expect(on.code).toBe(0);
    expect(on.text).toContain("Your Claude Code transcripts are private");
    const out = await s.cli(["start"]);
    expect(out.text).toContain("2026-11-26 abcdef12  add a retry to the importer");
    expect((out.data as { sessions: string; sessionsRead: number }).sessionsRead).toBe(1);
  });

  test("pasted content, tool results, sidechain and meta records never reach the card", async () => {
    const s = setup();
    s.transcript("aaaaaaaa-1.jsonl", [
      user("keep this <pasted_content id=1>PASTED-SECRET-BODY</pasted_content id=1> typed"),
      user([{ type: "tool_result", content: "TOOL-OUTPUT" }]),
      user([{ type: "text", text: "arrays work" }]),
      user("SIDECHAIN-LINE", { isSidechain: true }),
      user("META-LINE", { isMeta: true }),
      user("<command-name>/clear</command-name>"),
      user("hello <system-reminder>REMINDER-BODY</system-reminder>"),
      { type: "assistant", message: { content: "ASSISTANT-LINE" } },
    ]);
    await s.cli(["sessions", "on"]);
    const out = await s.cli(["start"]);
    expect(out.text).toContain("keep this  typed".replace("  ", " "));
    expect(out.text).toContain("arrays work");
    expect(out.text).toContain("hello");
    for (const bad of [
      "PASTED-SECRET-BODY",
      "TOOL-OUTPUT",
      "SIDECHAIN-LINE",
      "META-LINE",
      "ASSISTANT-LINE",
      "REMINDER-BODY",
      "command-name",
    ])
      expect(out.text).not.toContain(bad);
  });

  test("a secret in a typed line is redacted", async () => {
    const s = setup();
    const token = `ghp_${"a1B2c3D4".repeat(5)}`;
    s.transcript("aaaaaaaa-1.jsonl", [user(`use token ${token} for the push`)]);
    await s.cli(["sessions", "on"]);
    const out = await s.cli(["start"]);
    expect(out.text).not.toContain(token);
    expect(out.text).toContain("[redacted:github-token]");
  });

  test("a session older than 7 days is ignored", async () => {
    const s = setup();
    s.transcript("oldoldol-1.jsonl", [user("OLD-LINE")], 8);
    s.transcript("freshfre-1.jsonl", [user("FRESH-LINE")], 6);
    await s.cli(["sessions", "on"]);
    const out = await s.cli(["start"]);
    expect(out.text).not.toContain("OLD-LINE");
    expect(out.text).toContain("FRESH-LINE");
    expect((out.data as { sessionsRead: number }).sessionsRead).toBe(1);
  });

  test("an agent never sees the typed lines, even with consent on", async () => {
    const s = setup();
    s.transcript("aaaaaaaa-1.jsonl", [user("PRIVATE-TYPED-LINE")]);
    await s.cli(["sessions", "on"]);
    const out = await s.cli(
      ["start", "--json"],
      ctxFor(s.repo, { ...CODEX_ENV, ...s.env }, s.home),
    );
    expect(JSON.stringify(out.data)).not.toContain("PRIVATE-TYPED-LINE");
    expect(out.text).toContain("shown only to the person");
    expect((out.data as { sessionsRead: number }).sessionsRead).toBe(0);
  });

  test("turning consent on keeps other settings in config.json", async () => {
    const s = setup();
    writeFileSync(join(s.home, "config.json"), JSON.stringify({ sessions: {}, other: 1 }));
    await s.cli(["sessions", "on"]);
    expect(JSON.parse(readFileSync(join(s.home, "config.json"), "utf8")).other).toBe(1);
  });

  test("only the 5 newest files are read", async () => {
    const s = setup();
    for (let i = 0; i < 6; i++)
      s.transcript(`sess000${i}-x.jsonl`, [user(`line from ${i}`)], i + 1);
    await s.cli(["sessions", "on"]);
    const out = await s.cli(["start"]);
    expect(out.text).toContain("line from 4");
    expect(out.text).not.toContain("line from 5");
    expect((out.data as { sessionsRead: number }).sessionsRead).toBe(5);
  });

  test("another repo's sessions are not read", async () => {
    const s = setup();
    s.transcript("aaaaaaaa-1.jsonl", [user("OTHER-REPO-LINE")], 1, "/somewhere/else");
    await s.cli(["sessions", "on"]);
    const out = await s.cli(["start"]);
    expect(out.text).not.toContain("OTHER-REPO-LINE");
    expect(out.text).toContain("no recent Claude Code sessions for this repo");
  });

  test("a line typed in two sessions is listed under 'Said in more than one session'", async () => {
    const s = setup();
    s.transcript("sessionA-1.jsonl", [user("Run the tests, please!")], 1);
    s.transcript("sessionB-1.jsonl", [user("run the tests please")], 2);
    s.transcript("sessionC-1.jsonl", [user("only once")], 3);
    await s.cli(["sessions", "on"]);
    const out = await s.cli(["start"]);
    const section = out.text.split("Said in more than one session")[1] ?? "";
    expect(section).toContain("2 sessions");
    expect(section.toLowerCase()).toContain("run the tests");
    expect(section).not.toContain("only once");
  });

  test("sessions off turns it off again", async () => {
    const s = setup();
    s.transcript("aaaaaaaa-1.jsonl", [user("a typed line")]);
    await s.cli(["sessions", "on"]);
    expect((await s.cli(["sessions", "status"])).text).toContain("on");
    const agentOff = await s.cli(
      ["sessions", "off"],
      ctxFor(s.repo, { ...CLAUDE_ENV, ...s.env }, s.home),
    );
    expect(agentOff.code).toBe(0);
    const out = await s.cli(["start"]);
    expect(out.text).toContain("session context is off");
    expect(out.text).not.toContain("a typed line");
  });

  test("an invalid config.json is a loud error", async () => {
    const s = setup();
    writeFileSync(join(s.home, "config.json"), '{"sessions":{"x":"maybe"}}');
    for (const args of [["sessions", "status"], ["start"], ["sessions", "off"]]) {
      const out = await s.cli(args);
      expect(out.code).toBe(1);
      expect(out.text).toContain("config.json");
    }
    writeFileSync(join(s.home, "config.json"), "not json");
    expect((await s.cli(["start"])).code).toBe(1);
  });

  test("a bad subcommand is a usage error", async () => {
    const s = setup();
    expect((await s.cli(["sessions"])).code).toBe(2);
    expect((await s.cli(["sessions", "maybe"])).code).toBe(2);
  });
});
