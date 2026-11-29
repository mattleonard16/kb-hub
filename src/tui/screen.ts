export type TuiIo = {
  size(): { cols: number; rows: number };
  draw(lines: string[]): void;
  keys(): AsyncIterable<string>;
  onResize(listener: () => void): () => void;
  close(): void;
};

const isFinalByte = (ch: string) => ch >= "@" && ch <= "~";

const ARROWS: Record<string, string> = { A: "up", B: "down", C: "right", D: "left" };

/** Plain keys in one chunk of raw stdin. Unknown escape sequences and control bytes are dropped. */
function plainKeys(chunk: string): string[] {
  const chars = [...chunk];
  const keys: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? "";
    if (ch === "\x1b") {
      const intro = chars[i + 1];
      if (intro !== "[" && intro !== "O") {
        keys.push("escape");
        continue;
      }
      let end = i + 2;
      while (end < chars.length && !isFinalByte(chars[end] ?? "")) end++;
      const arrow = ARROWS[chars[end] ?? ""];
      if (arrow && end === i + 2) keys.push(arrow);
      i = end;
    } else if (ch === "\r" || ch === "\n") {
      keys.push("enter");
      if (ch === "\r" && chars[i + 1] === "\n") i++;
    } else if (ch === "\x7f") keys.push("backspace");
    else if (ch === "\t") keys.push("tab");
    else if (ch === "\x03") keys.push("ctrl-c");
    else if (ch === "\x04") keys.push("ctrl-d");
    else if (!/^\p{Cc}$/u.test(ch)) keys.push(ch);
  }
  return keys;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const MAX_PASTE = 65536;
const NAMED = new Set(["up", "down", "right", "left", "escape", "backspace", "ctrl-c", "ctrl-d"]);

export const PASTE = "paste:";

/**
 * Turns raw stdin into keys. Pasted text must never act as keys: a newline in it would start
 * a session halfway through, and the rest would reach the inbox, where a, d and c answer
 * gates. So a bracketed paste (the terminal marks it, also across chunks) and a chunk with
 * more than one printable character both become one "paste:<text>" key.
 */
export class KeyDecoder {
  private paste: string | undefined;

  feed(chunk: string): string[] {
    const keys: string[] = [];
    let rest = chunk;
    while (rest) {
      if (this.paste !== undefined) {
        const end = rest.indexOf(PASTE_END);
        this.paste = (this.paste + (end < 0 ? rest : rest.slice(0, end))).slice(0, MAX_PASTE);
        if (end < 0) return keys;
        keys.push(PASTE + this.paste);
        this.paste = undefined;
        rest = rest.slice(end + PASTE_END.length);
        continue;
      }
      const start = rest.indexOf(PASTE_START);
      keys.push(...typed(start < 0 ? rest : rest.slice(0, start)));
      if (start < 0) return keys;
      this.paste = "";
      rest = rest.slice(start + PASTE_START.length);
    }
    return keys;
  }
}

function typed(chunk: string): string[] {
  const keys = plainKeys(chunk);
  const printable = keys.filter((key) => !NAMED.has(key)).length;
  if (printable <= 1) return keys;
  const text = keys.map((key) =>
    key === "enter" ? "\n" : key === "tab" ? "\t" : NAMED.has(key) ? "" : key,
  );
  return [PASTE + text.join("")];
}

/** One chunk on its own; terminalIo keeps one KeyDecoder so a paste can span chunks. */
export function decodeKeys(chunk: string): string[] {
  return new KeyDecoder().feed(chunk);
}

const SIGNALS = { SIGTERM: 15, SIGHUP: 1 } as const;

/** The real terminal: alternate screen, hidden cursor, raw stdin. close() puts it all back. */
export function terminalIo(): TuiIo {
  const { stdin, stdout } = process;
  let closed = false;
  const onSignal: Partial<Record<keyof typeof SIGNALS, () => void>> = {};
  const restore = () => {
    stdout.write("\x1b[?2004l\x1b[?25h\x1b[?1049l");
    stdin.setRawMode(false);
    stdin.pause();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    process.off("exit", close);
    for (const [name, listener] of Object.entries(onSignal)) {
      if (listener) process.off(name, listener);
    }
    restore();
  };
  process.on("exit", close);
  for (const name of Object.keys(SIGNALS) as (keyof typeof SIGNALS)[]) {
    const listener = () => {
      close();
      process.exit(128 + SIGNALS[name]);
    };
    onSignal[name] = listener;
    process.on(name, listener);
  }
  stdout.write("\x1b[?1049h\x1b[?25l\x1b[?2004h");
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return {
    size: () => ({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 }),
    draw(lines) {
      stdout.write(`\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\r\n")}`);
    },
    async *keys() {
      const decoder = new KeyDecoder();
      for await (const chunk of stdin) yield* decoder.feed(String(chunk));
    },
    onResize(listener) {
      stdout.on("resize", listener);
      return () => stdout.off("resize", listener);
    },
    close,
  };
}
