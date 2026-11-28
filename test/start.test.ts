import { describe, expect, test } from "bun:test";
import { run } from "../src/cli.ts";
import { handoffCreate } from "../src/commands/handoff.ts";
import { CLAUDE_ENV, ctxFor, memLedger, tempRepo } from "./helpers.ts";

describe("baton start", () => {
  test("shows the branch, dirty files, last test and waiting handoffs", async () => {
    const repo = tempRepo();
    const db = memLedger();
    handoffCreate(ctxFor(repo, CLAUDE_ENV), db, {
      goal: "add input validation",
      acceptance: ["rejects text"],
      next: "write the test",
      observation: ["none yet"],
    });
    const out = await run(["start"], ctxFor(repo), db);
    expect(out.code).toBe(0);
    expect(out.text).toContain("Where you stopped");
    expect(out.text).toMatch(/branch \S+, [0-9a-f]{7} /);
    expect(out.text).toContain("tests: no tests recorded");
    expect(out.text).toContain("waiting handoff h-1: add input validation");
  });
});
