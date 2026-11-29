import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CardStore, TURN_TTL_MS } from "../src/cards/store.ts";
import { handoffCreate } from "../src/commands/handoff.ts";
import { runTest } from "../src/commands/test.ts";
import { accept } from "../src/desk/actions.ts";
import type { AgentEvent } from "../src/drivers/types.ts";
import { openLedger } from "../src/ledger/db.ts";
import { MIGRATIONS } from "../src/ledger/schema.ts";
import { CLAUDE_ENV, ctxFor, memLedger, tempDir, tempRepo } from "./helpers.ts";

type GateEvent = Extract<AgentEvent, { type: "approval-requested" }>;

const gate = (id: string, summary = "Write a.txt"): GateEvent => ({
  type: "approval-requested",
  id,
  kind: "patch",
  summary,
  options: [],
  raw: {},
});

function clock() {
  let t = Date.parse("2026-11-27T12:00:00Z");
  return () => {
    t += 1000;
    return new Date(t);
  };
}

const turn = (over: Partial<Parameters<CardStore["putTurn"]>[0]> = {}) => ({
  sessionKey: "s1",
  sessionId: "sess",
  turnId: "t1",
  runId: null,
  status: "completed",
  paths: ["a.txt"],
  counts: { commands: 2 },
  ...over,
});

const newStore = () => new CardStore(memLedger(), "/repo", clock());

describe("migration 2", () => {
  test("creates the cards table on a fresh ledger", () => {
    const db = memLedger();
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.length });
    expect(db.query("SELECT COUNT(*) AS n FROM cards").get()).toEqual({ n: 0 });
  });

  test("applies to a ledger already at user_version 1", () => {
    const home = tempDir();
    const old = new Database(join(home, "ledger.sqlite"), { create: true });
    old.exec(MIGRATIONS[0] ?? "");
    old.exec("PRAGMA user_version = 1");
    old.close();
    const db = openLedger(home);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.length });
    expect(db.query("SELECT COUNT(*) AS n FROM cards").get()).toEqual({ n: 0 });
    db.close();
  });
});

describe("card text", () => {
  test("title and detail never reach the table", () => {
    const db = memLedger();
    const store = new CardStore(db, "/repo", clock());
    const card = store.putTurn(turn({ title: "PROMPT-SECRET", detail: "CONTENT-SECRET" }));
    expect(card.title).toBe("PROMPT-SECRET");
    expect(card.detail).toBe("CONTENT-SECRET");
    const dump = JSON.stringify(db.query("SELECT * FROM cards").all());
    expect(dump).not.toContain("PROMPT-SECRET");
    expect(dump).not.toContain("CONTENT-SECRET");
  });

  test("a new store titles a persisted turn card from its counts", () => {
    const db = memLedger();
    new CardStore(db, "/repo", clock()).putTurn(turn({ paths: ["a", "b"] }));
    const [card] = new CardStore(db, "/repo", clock()).inbox();
    expect(card?.title).toBe("turn completed · 2 files · 2 commands");
  });
});

describe("gate cards", () => {
  test("live only in memory, come first, and close when answered or dropped", () => {
    const db = memLedger();
    const store = new CardStore(db, "/repo", clock());
    store.putTurn(turn());
    const g = store.openGate("s1", gate("g1"), null);
    store.openGate("s2", gate("g2"), null);
    expect(g.key).toBe("gate:s1:g1");
    expect(g.title).toBe("patch: Write a.txt");
    expect(store.inbox().map((c) => c.key)).toEqual(["gate:s1:g1", "gate:s2:g2", "turn:sess:t1"]);
    expect(db.query("SELECT COUNT(*) AS n FROM cards").get()).toEqual({ n: 1 });
    store.closeGate("s1", "g1");
    expect(store.get("gate:s1:g1")).toBeUndefined();
    store.dropSession("s2");
    expect(store.inbox().map((c) => c.kind)).toEqual(["turn"]);
  });

  test("done() throws for a gate and for an unknown key", () => {
    const store = newStore();
    const g = store.openGate("s1", gate("g1"), null);
    expect(() => store.done(g.key)).toThrow();
    expect(() => store.done("turn:nope")).toThrow();
    expect(store.get(g.key)).toBeDefined();
  });

  test("clips title to 200 and detail to 4000 characters", () => {
    const g = newStore().openGate("s1", gate("g1", "x".repeat(5000)), null);
    expect(g.title).toHaveLength(200);
    expect(g.detail).toHaveLength(4000);
  });
});

describe("live cards", () => {
  test("sit between gate cards and persisted cards, and close on closeLive", () => {
    const store = newStore();
    store.putTurn(turn());
    const live = store.openLive("s1", "claude: fix it");
    store.openGate("s1", gate("g1"), null);
    expect(live).toMatchObject({
      key: "live:s1",
      kind: "turn",
      ref: "s1",
      sessionKey: "s1",
      status: "running",
      title: "claude: fix it",
    });
    expect(store.inbox().map((c) => c.key)).toEqual(["gate:s1:g1", "live:s1", "turn:sess:t1"]);
    store.closeLive("s1");
    expect(store.get("live:s1")).toBeUndefined();
    expect(store.inbox().map((c) => c.kind)).toEqual(["gate", "turn"]);
  });

  test("never reach the table, and done() refuses them", () => {
    const db = memLedger();
    const store = new CardStore(db, "/repo", clock());
    const live = store.openLive("s1", "PROMPT-SECRET");
    expect(db.query("SELECT COUNT(*) AS n FROM cards").get()).toEqual({ n: 0 });
    expect(() => store.done(live.key)).toThrow();
    expect(store.get(live.key)).toBeDefined();
  });
});

describe("putTurn", () => {
  test("upserts on session and turn, and caps paths at 200", () => {
    const db = memLedger();
    const store = new CardStore(db, "/repo", clock());
    store.putTurn(turn({ status: "running" }));
    const paths = Array.from({ length: 250 }, (_, i) => `f${i}`);
    const card = store.putTurn(turn({ status: "completed", paths }));
    expect(db.query("SELECT COUNT(*) AS n FROM cards").get()).toEqual({ n: 1 });
    expect(card.status).toBe("completed");
    expect(card.paths).toHaveLength(200);
    expect(card.counts.files).toBe(250);
  });

  test("done() hides the card until the next turn update reopens it", () => {
    const store = newStore();
    const card = store.putTurn(turn());
    store.done(card.key);
    expect(store.inbox()).toEqual([]);
    store.putTurn(turn({ turnId: "t2" }));
    expect(store.inbox().map((c) => c.ref)).toEqual(["sess:t2"]);
  });
});

describe("refresh", () => {
  const FIELDS = { goal: "ship it", acceptance: ["a"], next: "n", observation: ["1 fail"] };
  const suite = ["sh", "-c", "if [ -f fail ]; then echo ' 1 fail'; exit 1; fi; echo ' 2 pass'"];

  test("a waiting handoff becomes a card and is done after accept", async () => {
    const repo = tempRepo();
    const db = memLedger();
    const agent = ctxFor(repo, CLAUDE_ENV);
    const person = ctxFor(repo);
    await runTest(agent, db, suite, true);
    handoffCreate(agent, db, FIELDS);
    const store = new CardStore(db, realpathSync(repo), clock());
    store.refresh(person);
    const [card] = store.inbox();
    expect(card?.key).toBe("handoff:h-1");
    expect(card?.title).toBe("handoff h-1: ship it");
    expect(accept(person, db, "h-1").code).toBe(0);
    store.refresh(person);
    expect(store.inbox()).toEqual([]);
    expect(store.get("handoff:h-1")?.state).toBe("done");
  });

  test("a failing test command becomes a card and is done once it passes", async () => {
    const repo = tempRepo();
    const db = memLedger();
    const agent = ctxFor(repo, CLAUDE_ENV);
    const person = ctxFor(repo);
    writeFileSync(join(repo, "fail"), "");
    await runTest(agent, db, suite, true);
    const store = new CardStore(db, realpathSync(repo), clock());
    store.refresh(person);
    store.refresh(person);
    const cards = store.inbox();
    expect(cards).toHaveLength(1);
    expect(cards[0]?.kind).toBe("test");
    expect(cards[0]?.counts).toEqual({ passed: 0, failed: 1 });
    expect(cards[0]?.title).toBe(`tests failed: ${suite.join(" ")}`);
    rmSync(join(repo, "fail"));
    await runTest(agent, db, suite, true);
    store.refresh(person);
    expect(store.inbox()).toEqual([]);
  });
});

describe("expiry", () => {
  test("refresh marks turn cards untouched for 3 days done, keeps the row, and a new turn reopens it", () => {
    let t = Date.parse("2026-11-20T12:00:00Z");
    const store = new CardStore(memLedger(), "/repo", () => new Date(t));
    store.putTurn(turn({ sessionKey: "old", sessionId: "old", turnId: "t1" }));
    t += TURN_TTL_MS - 1000;
    store.putTurn(turn({ sessionKey: "new", sessionId: "new", turnId: "t1" }));
    t += 2000;
    store.refresh(ctxFor(tempRepo()));
    expect(store.inbox().map((c) => c.ref)).toEqual(["new:t1"]);
    expect(store.get("turn:old:t1")?.state).toBe("done");
    store.putTurn(turn({ sessionKey: "old", sessionId: "old", turnId: "t1" }));
    expect(
      store
        .inbox()
        .map((c) => c.ref)
        .sort(),
    ).toEqual(["new:t1", "old:t1"]);
  });
});

describe("stored rows", () => {
  test("corrupt paths and counts JSON read back as empty", () => {
    const db = memLedger();
    const store = new CardStore(db, "/repo", clock());
    store.putTurn(turn());
    db.query("UPDATE cards SET paths = '{oops', counts = '[1,\"x\"]'").run();
    const [card] = store.inbox();
    expect(card?.paths).toEqual([]);
    expect(card?.counts).toEqual({});
  });
});

describe("inbox", () => {
  test("lists persisted cards newest first and honors the limit", () => {
    const store = newStore();
    for (const id of ["t1", "t2", "t3"]) store.putTurn(turn({ turnId: id }));
    store.openGate("s1", gate("g1"), null);
    expect(store.inbox().map((c) => c.key)).toEqual([
      "gate:s1:g1",
      "turn:sess:t3",
      "turn:sess:t2",
      "turn:sess:t1",
    ]);
    expect(store.inbox(2).map((c) => c.key)).toEqual(["gate:s1:g1", "turn:sess:t3"]);
    expect(store.inbox(1).map((c) => c.key)).toEqual(["gate:s1:g1"]);
  });
});

describe("onChange", () => {
  test("fires on changes, and a throwing listener does not stop the others", () => {
    const store = newStore();
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      let calls = 0;
      store.onChange(() => {
        throw new Error("boom");
      });
      const off = store.onChange(() => calls++);
      store.putTurn(turn());
      store.openGate("s1", gate("g1"), null);
      expect(calls).toBe(2);
      expect(errors).toHaveLength(2);
      off();
      store.closeGate("s1", "g1");
      expect(calls).toBe(2);
    } finally {
      console.error = original;
    }
  });
});
