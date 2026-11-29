import { z } from "zod";
import type { AgentEvent } from "../drivers/types.ts";
import type { Ledger } from "../ledger/db.ts";
import type { Ctx } from "../lib/context.ts";
import { waitingHandoffs } from "../packet/store.ts";

type GateEvent = Extract<AgentEvent, { type: "approval-requested" }>;

export type CardKind = "gate" | "turn" | "handoff" | "test";

export type Card = {
  key: string;
  kind: CardKind;
  ref: string;
  sessionKey?: string;
  runId: number | null;
  state: "open" | "done";
  status?: string;
  paths: string[];
  counts: Record<string, number>;
  title: string;
  detail?: string;
  created: string;
  updated: string;
};

type CardRow = {
  id: number;
  run_id: number | null;
  kind: Exclude<CardKind, "gate">;
  ref: string;
  status: string | null;
  state: "open" | "done";
  paths: string;
  counts: string;
  created: string;
  updated: string;
};

type Memory = { title: string; detail?: string; sessionKey?: string };

const MAX_PATHS = 200;
const MAX_MEMORY = 1000;
const MAX_STATUS = 32;
const MAX_TITLE = 200;
const MAX_DETAIL = 4000;
export const TURN_TTL_MS = 3 * 24 * 60 * 60 * 1000;

const PathsSchema = z.array(z.string());
const CountsSchema = z.record(z.string(), z.number());

const clip = (text: string, max: number): string => text.slice(0, max);

function readJson<T>(text: string, schema: z.ZodType<T>, fallback: T): T {
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

const persistedKey = (kind: string, ref: string) => `${kind}:${ref}`;

/**
 * What needs the person. Gate cards live only in memory while their session lives. The other
 * kinds persist as paths, counts and status; their title and detail text stay in memory so the
 * ledger never holds prompts or file contents.
 */
export class CardStore {
  private readonly gates = new Map<string, Card>();
  private readonly live = new Map<string, Card>();
  private readonly memory = new Map<string, Memory>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly db: Ledger,
    private readonly repo: string,
    private readonly now: () => Date,
  ) {}

  inbox(limit = 200): Card[] {
    const cards = [...this.gates.values(), ...this.live.values()].slice(0, limit);
    if (cards.length >= limit) return cards;
    const rows = this.db
      .query<CardRow, { repo: string; limit: number }>(
        `SELECT * FROM cards WHERE repo = $repo AND state = 'open'
         ORDER BY updated DESC, id DESC LIMIT $limit`,
      )
      .all({ repo: this.repo, limit: limit - cards.length });
    return [...cards, ...rows.map((row) => this.toCard(row))];
  }

  get(key: string): Card | undefined {
    const open = this.gates.get(key) ?? this.live.get(key);
    if (open) return open;
    const row = this.rowByKey(key);
    return row ? this.toCard(row) : undefined;
  }

  openGate(sessionKey: string, gate: GateEvent, runId: number | null): Card {
    const at = this.now().toISOString();
    const card: Card = {
      key: `gate:${sessionKey}:${gate.id}`,
      kind: "gate",
      ref: gate.id,
      sessionKey,
      runId,
      state: "open",
      paths: [],
      counts: {},
      title: clip(`${gate.kind}: ${gate.summary}`, MAX_TITLE),
      detail: clip(gate.summary, MAX_DETAIL),
      created: at,
      updated: at,
    };
    this.gates.set(card.key, card);
    this.emit();
    return card;
  }

  openLive(sessionKey: string, title: string): Card {
    const at = this.now().toISOString();
    const card: Card = {
      key: `live:${sessionKey}`,
      kind: "turn",
      ref: sessionKey,
      sessionKey,
      runId: null,
      state: "open",
      status: "running",
      paths: [],
      counts: {},
      title: clip(title, MAX_TITLE),
      created: at,
      updated: at,
    };
    this.live.set(card.key, card);
    this.emit();
    return card;
  }

  closeLive(sessionKey: string): void {
    if (this.live.delete(`live:${sessionKey}`)) this.emit();
  }

  closeGate(sessionKey: string, gateId: string): void {
    if (this.gates.delete(`gate:${sessionKey}:${gateId}`)) this.emit();
  }

  dropSession(sessionKey: string): void {
    let removed = false;
    for (const [key, card] of this.gates) {
      if (card.sessionKey !== sessionKey) continue;
      this.gates.delete(key);
      removed = true;
    }
    if (removed) this.emit();
  }

  putTurn(t: {
    sessionKey: string;
    sessionId: string;
    turnId: string;
    runId: number | null;
    status: string;
    paths: string[];
    counts: Record<string, number>;
    title?: string;
    detail?: string;
  }): Card {
    const ref = `${t.sessionId}:${t.turnId}`;
    const counts = { ...t.counts, files: t.counts.files ?? t.paths.length };
    const at = this.now().toISOString();
    const row = this.db
      .query<CardRow, Record<string, string | number | null>>(
        `INSERT INTO cards (repo, run_id, kind, ref, status, state, paths, counts, created, updated)
         VALUES ($repo, $run, 'turn', $ref, $status, 'open', $paths, $counts, $at, $at)
         ON CONFLICT (repo, kind, ref) DO UPDATE SET
           run_id = COALESCE(excluded.run_id, cards.run_id),
           status = excluded.status, state = 'open',
           paths = excluded.paths, counts = excluded.counts, updated = excluded.updated
         RETURNING *`,
      )
      .get({
        repo: this.repo,
        run: t.runId,
        ref,
        status: clip(t.status, MAX_STATUS),
        paths: JSON.stringify(t.paths.slice(0, MAX_PATHS)),
        counts: JSON.stringify(counts),
        at,
      });
    if (!row) throw new Error("could not record the turn card");
    const key = persistedKey("turn", ref);
    this.remember(key, {
      title: t.title ?? this.fallbackTitle(row),
      detail: t.detail,
      sessionKey: t.sessionKey,
    });
    this.emit();
    return this.toCard(row);
  }

  refresh(ctx: Ctx): void {
    const changed = this.refreshHandoffs(ctx) + this.refreshTests() + this.expireTurns();
    if (changed > 0) this.emit();
  }

  done(key: string): void {
    if (this.gates.has(key) || key.startsWith("gate:") || key.startsWith("live:")) {
      throw new Error(
        `this card closes only when its gate is answered or its session ends: ${key}`,
      );
    }
    const row = this.rowByKey(key);
    if (!row) throw new Error(`unknown card: ${key}`);
    this.db
      .query("UPDATE cards SET state = 'done', updated = $at WHERE id = $id")
      .run({ at: this.now().toISOString(), id: row.id });
    this.emit();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Rows stay for the ledger; only the inbox stops listing a turn nobody touched for days. */
  private expireTurns(): number {
    const cutoff = new Date(this.now().getTime() - TURN_TTL_MS).toISOString();
    return this.db
      .query(
        "UPDATE cards SET state = 'done' WHERE repo = $repo AND kind = 'turn' AND state = 'open' AND updated < $cutoff",
      )
      .run({ repo: this.repo, cutoff }).changes;
  }

  private refreshHandoffs(ctx: Ctx): number {
    const waiting = waitingHandoffs(ctx, this.db, this.repo);
    let changed = 0;
    for (const h of waiting) {
      changed += this.insertCard("handoff", h.id, null, "{}");
      this.remember(persistedKey("handoff", h.id), {
        title: clip(`handoff ${h.id}: ${h.goal || "(no goal yet)"}`, MAX_TITLE),
      });
    }
    const ids = new Set(waiting.map((h) => h.id));
    const open = this.db
      .query<{ id: number; ref: string }, { repo: string }>(
        "SELECT id, ref FROM cards WHERE repo = $repo AND kind = 'handoff' AND state = 'open'",
      )
      .all({ repo: this.repo });
    for (const card of open) {
      if (!ids.has(card.ref)) changed += this.markDone(card.id);
    }
    return changed;
  }

  private refreshTests(): number {
    const latest = this.db
      .query<
        { id: number; cmd: string; exit_code: number; passed: number; failed: number },
        { repo: string }
      >(
        `SELECT id, cmd, exit_code, passed, failed FROM test_results
         WHERE repo = $repo AND id IN (SELECT MAX(id) FROM test_results WHERE repo = $repo GROUP BY cmd)`,
      )
      .all({ repo: this.repo });
    let changed = 0;
    for (const row of latest) {
      const failing = row.exit_code !== 0;
      if (failing) {
        const counts = JSON.stringify({ passed: row.passed, failed: row.failed });
        changed += this.insertCard("test", String(row.id), null, counts);
        this.remember(persistedKey("test", String(row.id)), {
          title: `tests failed: ${row.cmd}`,
        });
      }
      const stale = this.db
        .query<{ id: number }, { repo: string; cmd: string; latest: number; failing: number }>(
          `SELECT cards.id FROM cards JOIN test_results t ON t.id = CAST(cards.ref AS INTEGER)
           WHERE cards.repo = $repo AND cards.kind = 'test' AND cards.state = 'open'
             AND t.repo = $repo AND t.cmd = $cmd AND (t.id < $latest OR $failing = 0)`,
        )
        .all({ repo: this.repo, cmd: row.cmd, latest: row.id, failing: failing ? 1 : 0 });
      for (const card of stale) changed += this.markDone(card.id);
    }
    return changed;
  }

  private insertCard(kind: string, ref: string, runId: number | null, counts: string): number {
    const at = this.now().toISOString();
    return this.db
      .query(
        `INSERT INTO cards (repo, run_id, kind, ref, state, counts, created, updated)
         VALUES ($repo, $run, $kind, $ref, 'open', $counts, $at, $at)
         ON CONFLICT (repo, kind, ref) DO NOTHING`,
      )
      .run({ repo: this.repo, run: runId, kind, ref, counts, at }).changes;
  }

  private markDone(id: number): number {
    return this.db
      .query("UPDATE cards SET state = 'done', updated = $at WHERE id = $id")
      .run({ at: this.now().toISOString(), id }).changes;
  }

  private rowByKey(key: string): CardRow | undefined {
    const split = key.indexOf(":");
    if (split < 0) return undefined;
    return (
      this.db
        .query<CardRow, { repo: string; kind: string; ref: string }>(
          "SELECT * FROM cards WHERE repo = $repo AND kind = $kind AND ref = $ref",
        )
        .get({ repo: this.repo, kind: key.slice(0, split), ref: key.slice(split + 1) }) ?? undefined
    );
  }

  private toCard(row: CardRow): Card {
    const paths = readJson(row.paths, PathsSchema, []);
    const counts = readJson(row.counts, CountsSchema, {});
    const key = persistedKey(row.kind, row.ref);
    const mem = this.memory.get(key);
    return {
      key,
      kind: row.kind,
      ref: row.ref,
      sessionKey: mem?.sessionKey,
      runId: row.run_id,
      state: row.state,
      status: row.status ?? undefined,
      paths,
      counts,
      title:
        mem?.title ??
        this.fallbackTitle({
          ...row,
          paths: JSON.stringify(paths),
          counts: JSON.stringify(counts),
        }),
      detail: mem?.detail,
      created: row.created,
      updated: row.updated,
    };
  }

  // After a restart the memory is empty; rebuild what the stored columns can say.
  private fallbackTitle(row: CardRow): string {
    const counts = readJson(row.counts, CountsSchema, {});
    if (row.kind === "turn") {
      return `turn ${row.status ?? "unknown"} · ${counts.files ?? 0} files · ${counts.commands ?? 0} commands`;
    }
    if (row.kind === "test") {
      const test = this.db
        .query<{ cmd: string }, { repo: string; id: number }>(
          "SELECT cmd FROM test_results WHERE repo = $repo AND id = $id",
        )
        .get({ repo: this.repo, id: Number(row.ref) });
      return `tests failed: ${test?.cmd ?? row.ref}`;
    }
    return `handoff ${row.ref}`;
  }

  private remember(key: string, entry: Memory): void {
    this.memory.delete(key);
    this.memory.set(key, entry);
    if (this.memory.size > MAX_MEMORY) {
      const oldest = this.memory.keys().next().value;
      if (oldest !== undefined) this.memory.delete(oldest);
    }
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("baton: a card listener threw", error);
      }
    }
  }
}
