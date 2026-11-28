// Manual check against the real "codex app-server".
// bun scripts/codex-probe.ts          handshake only
// bun scripts/codex-probe.ts --turn   also run one turn (uses your Codex login and tokens)
import { CodexSession } from "../src/drivers/codex";
import type { AgentEvent } from "../src/drivers/types";

const withTurn = process.argv.includes("--turn");
const session = new CodexSession({ cwd: process.cwd() });
let done: () => void = () => {};
const finished = new Promise<void>((resolve) => {
  done = resolve;
});

session.onEvent((event: AgentEvent) => {
  console.log(JSON.stringify(event));
  if (event.type === "turn-completed") done();
  if (event.type === "approval-requested") {
    if (event.kind === "other") {
      console.log("approval of an unsupported kind; interrupting the turn without an answer");
      process.exitCode = 1;
      void session.interrupt();
      return;
    }
    console.log("approval requested; answering decline so the probe cannot change anything");
    void session.answerApproval(event.id, "decline");
  }
});

const timer = setTimeout(() => {
  console.error("probe timed out after 120s");
  void session.close().then(() => process.exit(1));
}, 120_000);

try {
  await session.start();
  console.log(`server: ${session.serverUserAgent}`);
  if (withTurn) {
    await session.send("Reply with the single word ok.");
    await finished;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  await session.close();
}
