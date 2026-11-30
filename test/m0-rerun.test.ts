import { describe, expect, test } from "bun:test";
import { detectIdentity } from "../src/lib/identity.ts";

describe("codex identity", () => {
  test("CODEX_SANDBOX alone still marks an agent session", () => {
    expect(detectIdentity({ CODEX_SANDBOX: "seatbelt" })).toMatchObject({
      vendor: "codex",
      agent: true,
    });
  });

  test("the Codex CLI version comes from CODEX_VERSION and the model stays unknown", () => {
    expect(detectIdentity({ CODEX_THREAD_ID: "t-1", CODEX_VERSION: "0.172.0" })).toMatchObject({
      vendor: "codex",
      model: "unknown",
      session_id: "t-1",
      cli_version: "0.172.0",
    });
  });
});
