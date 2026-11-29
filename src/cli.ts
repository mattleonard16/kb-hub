#!/usr/bin/env bun
import { parseArgs } from "node:util";
import {
  type CreateFlags,
  handoffCreate,
  handoffEdit,
  handoffList,
  handoffRead,
  lint,
} from "./commands/handoff.ts";
import { init } from "./commands/init.ts";
import { runAgent } from "./commands/run.ts";
import { start } from "./commands/start.ts";
import { status } from "./commands/status.ts";
import { runTest } from "./commands/test.ts";
import { runTui } from "./commands/tui.ts";
import { accept, prepareHandoff } from "./desk/actions.ts";
import { type Ledger, openLedger } from "./ledger/db.ts";
import { type Ctx, defaultCtx, type Outcome, ok, UsageError } from "./lib/context.ts";
import { parseDriver } from "./run/open.ts";

export const HELP = `baton: a local workspace that starts and drives Codex and Claude Code sessions
(baton run). It also has handoff packets, redlines and an outcome ledger.
An agent starts only when you ask for that session in your own terminal.

  baton init                              set up .baton/, .gitignore, agent instructions
  baton run [--driver claude|codex] [--resume id] [--handoff h-N] [prompt...]
                                          start one turn (Codex by default), watch it, answer each
                                          approval with a key
  baton start                             where you stopped: branch, dirty files, last test, waiting handoffs
  baton accept <handoff> [--reject] [--note] record your verdict on a handoff (h-1)
  baton prepare handoff [fields]          write a packet pre-filled from the ledger
  baton handoff create [fields|--file f]  write a packet (agents)
  baton handoff read <id>                 print a packet (records who picked it up)
  baton handoff edit <id> [--file f]      redline a packet in $EDITOR; ~~strike~~ moves to dead_ends
  baton handoff list                      list packets
  baton lint [ids...]                     validate packets (exit 1 on a missing field)
  baton test -- <cmd...>                  run tests and record the result
  baton status                            who Baton thinks is running, and ledger counts
  baton tui                               the inbox: what waits for you, and each turn

Fields: --goal --acceptance (repeat) --state in-progress|blocked --next --observation (repeat)
        --verify <cmd> --dead-end (repeat) --decision (repeat) --constraint (repeat) --body
Every command takes --json. Exit codes: 0 ok, 1 validation failed, 2 usage error.`;

const FIELD_OPTIONS = {
  file: { type: "string" },
  goal: { type: "string" },
  acceptance: { type: "string", multiple: true },
  state: { type: "string" },
  next: { type: "string" },
  observation: { type: "string", multiple: true },
  verify: { type: "string" },
  "dead-end": { type: "string", multiple: true },
  decision: { type: "string", multiple: true },
  constraint: { type: "string", multiple: true },
  parent: { type: "string" },
  "depends-on": { type: "string", multiple: true },
  body: { type: "string" },
} as const;

const OPTIONS = {
  json: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
  reject: { type: "boolean", default: false },
  note: { type: "string" },
  editor: { type: "string" },
  resume: { type: "string" },
  handoff: { type: "string" },
  driver: { type: "string" },
  ...FIELD_OPTIONS,
} as const;

async function readStdin(): Promise<string> {
  return await new Response(Bun.stdin.stream()).text();
}

/** Runs one CLI invocation. Exported so tests drive the real argument handling. */
export async function run(
  argv: string[],
  ctx: Ctx,
  db?: Ledger,
): Promise<Outcome & { json: boolean }> {
  const dash = argv.indexOf("--");
  const before = dash === -1 ? argv : argv.slice(0, dash);
  const after = dash === -1 ? [] : argv.slice(dash + 1);
  let json = false;
  try {
    const { values, positionals } = parseArgs({
      args: before,
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
    });
    json = values.json;
    const [cmd, sub, ...rest] = positionals;
    if (values.help || !cmd || cmd === "help") return { ...ok(null, HELP), json };
    const ledger = () => {
      db ??= openLedger(ctx.home);
      return db;
    };
    const fields = values as CreateFlags;
    const out = await dispatch(cmd, sub, rest, after, values, fields, ctx, ledger);
    return { ...out, json };
  } catch (err) {
    if (
      err instanceof UsageError ||
      (err as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")
    ) {
      return {
        code: 2,
        data: { ok: false, error: (err as Error).message },
        text: `baton: ${(err as Error).message}`,
        json,
      };
    }
    throw err;
  }
}

async function dispatch(
  cmd: string,
  sub: string | undefined,
  rest: string[],
  after: string[],
  values: {
    reject: boolean;
    note?: string | undefined;
    editor?: string | undefined;
    file?: string | undefined;
    json: boolean;
    resume?: string | undefined;
    handoff?: string | undefined;
    driver?: string | undefined;
  },
  fields: CreateFlags,
  ctx: Ctx,
  ledger: () => Ledger,
): Promise<Outcome> {
  const needStdin = async (file: string | undefined) =>
    file === "-" ? await readStdin() : undefined;
  switch (cmd) {
    case "init":
      return init(ctx);
    case "run":
      return runAgent(ctx, ledger(), {
        words: [sub, ...rest].filter((x): x is string => !!x),
        driver: parseDriver(values.driver),
        resume: values.resume,
        handoff: values.handoff,
        json: values.json,
      });
    case "start":
      return start(ctx, ledger());
    case "accept":
      return accept(ctx, ledger(), sub, { reject: values.reject, note: values.note });
    case "prepare":
      if (sub === "handoff") return prepareHandoff(ctx, ledger(), fields);
      throw new UsageError("usage: baton prepare handoff");
    case "handoff":
      switch (sub) {
        case "create":
          return handoffCreate(ctx, ledger(), fields, await needStdin(fields.file));
        case "read":
          return handoffRead(ctx, ledger(), rest[0]);
        case "edit":
          return handoffEdit(ctx, ledger(), rest[0], { file: values.file, editor: values.editor });
        case "list":
          return handoffList(ctx, ledger());
        default:
          throw new UsageError("usage: baton handoff create|read|edit|list");
      }
    case "lint":
      return lint(
        ctx,
        ledger(),
        [sub, ...rest].filter((x): x is string => !!x),
      );
    case "test":
      return runTest(ctx, ledger(), after);
    case "status":
      return status(ctx, ledger());
    case "tui":
      if (values.json) throw new UsageError("baton tui has no --json output");
      return runTui(ctx, ledger());
    default:
      throw new UsageError(`unknown command: ${cmd} (try baton help)`);
  }
}

if (import.meta.main) {
  const out = await run(process.argv.slice(2), defaultCtx());
  if (out.json) console.log(JSON.stringify(out.data, null, 2));
  else if (out.text) (out.code === 0 ? console.log : console.error)(out.text);
  process.exit(out.code);
}
