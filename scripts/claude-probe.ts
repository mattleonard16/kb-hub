// Manual check of the Claude Code driver against the person's real claude executable.
// It uses your Claude plan sign-in and a few tokens. Each run works in a new temp directory.
// bun scripts/claude-probe.ts                    sign-in check only
// bun scripts/claude-probe.ts --turn accept      one turn that asks to write probe.txt; answers
//                                                 every gate with accept, decline or cancel
// bun scripts/claude-probe.ts --resume <id>      resume a session; counts events before the turn
// bun scripts/claude-probe.ts --big              a turn whose command prints about 40 MB
// bun scripts/claude-probe.ts --fail             a turn whose command fails (exit 1)
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeSession } from "../src/drivers/claude";
import type { AgentEvent } from "../src/drivers/types";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : (args[i + 1] ?? "");
};
const decision = flag("--turn");
const resume = flag("--resume");
const big = args.includes("--big");
const fail = args.includes("--fail");
const executable = Bun.which("claude");
if (!executable) throw new Error("claude is not on PATH");

const cwd = mkdtempSync(join(tmpdir(), "baton-claude-probe-"));
Bun.spawnSync(["git", "init", "-q"], { cwd });
// A probe started from inside an agent session must not hand that session's ids to the child.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_PID)/.test(k)),
);
const session = new ClaudeSession({
  cwd,
  executable,
  env,
  ...(resume ? { resumeSessionId: resume } : {}),
});

let peakRss = process.memoryUsage().rss;
const sampler = setInterval(() => {
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
}, 50);
let events = 0;
let done: () => void = () => {};
const finished = new Promise<void>((resolve) => {
  done = resolve;
});
const short = (e: AgentEvent) => (e.type === "approval-requested" ? { ...e, raw: undefined } : e);

session.onEvent((event) => {
  events++;
  console.log(JSON.stringify(short(event)).slice(0, 300));
  if (event.type === "turn-completed" || /exited unexpectedly/.test(JSON.stringify(event))) done();
  if (event.type === "approval-requested") {
    const answer = decision ?? "decline";
    console.log(`gate: answering ${answer}`);
    void session.answerApproval(event.id, answer);
  }
});

const timer = setTimeout(() => {
  console.error("probe timed out after 180s");
  void session.close().then(() => process.exit(1));
}, 180_000);

try {
  await session.start();
  console.log("sign-in: Claude plan (firstParty, no API key)");
  if (resume) {
    await Bun.sleep(3000);
    console.log(`events before the resumed turn: ${events}`);
  }
  const prompt = big
    ? "Run this exact shell command once: seq 1 5000000 . Then reply with the single word done."
    : fail
      ? "Run this exact shell command once: ls /baton-probe-missing . Then reply with the single word done."
      : "Use the Write tool to create probe.txt containing the word ok. If that is denied, do not retry and do not use any other tool: reply with the single word stopped. Otherwise reply with the single word done.";
  if (decision || resume || big || fail) {
    await session.send(prompt);
    await finished;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  clearInterval(sampler);
  await session.close();
  console.log(`session: ${session.sessionId ?? "none"}`);
  console.log(`probe.txt written: ${existsSync(join(cwd, "probe.txt"))}`);
  console.log(`peak rss: ${Math.round(peakRss / 1048576)} MB`);
}
