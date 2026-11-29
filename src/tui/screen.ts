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
  /** The start of a paste marker that the end of the last chunk cut off. */
  private carry = "";
  /** Ctrl-C ended a paste early: the rest of it is dropped until its end marker comes. */
  private draining = false;

  feed(chunk: string): string[] {
    // Ctrl-C on its own always gets through, so a paste whose end marker never comes cannot
    // lock the person out.
    if ((this.paste !== undefined || this.draining) && chunk === "\x03") {
      this.draining = this.paste !== undefined;
      this.paste = undefined;
      this.carry = "";
      return ["ctrl-c"];
    }
    if (this.draining) {
      const end = chunk.indexOf(PASTE_END);
      if (end < 0) return [];
      this.draining = false;
      return this.feed(chunk.slice(end + PASTE_END.length));
    }
    const keys: string[] = [];
    let rest = this.carry + chunk;
    // A carried "\x1b[" that the next chunk does not continue into a marker was a key of its
    // own; decoding the two together would swallow the next key.
    if (this.carry && this.paste === undefined && !continues(rest, PASTE_START)) {
      keys.push(...typed(this.carry));
      rest = chunk;
    }
    this.carry = "";
    let pasted = false;
    while (rest) {
      if (this.paste !== undefined) {
        const end = rest.indexOf(PASTE_END);
        if (end < 0) {
          const keep = partialMarker(rest, PASTE_END, 1);
          this.carry = rest.slice(rest.length - keep);
          this.paste = (this.paste + rest.slice(0, rest.length - keep)).slice(0, MAX_PASTE);
          return keys;
        }
        keys.push(PASTE + (this.paste + rest.slice(0, end)).slice(0, MAX_PASTE));
        this.paste = undefined;
        pasted = true;
        rest = rest.slice(end + PASTE_END.length);
        continue;
      }
      const start = rest.indexOf(PASTE_START);
      let plain = start < 0 ? rest : rest.slice(0, start);
      if (start < 0) {
        // A lone ESC is the Escape key, so only "\x1b[" or longer waits for the next chunk.
        const keep = partialMarker(plain, PASTE_START, 2);
        this.carry = plain.slice(plain.length - keep);
        plain = plain.slice(0, plain.length - keep);
      }
      // Text after a paste in the same read came with the paste, not from a key press.
      if (pasted) {
        const text = pasteText(plain);
        if (text) keys.push(PASTE + text);
      } else keys.push(...typed(plain));
      if (start < 0) return keys;
      this.paste = "";
      rest = rest.slice(start + PASTE_START.length);
    }
    return keys;
  }
}

const continues = (text: string, marker: string) =>
  text.startsWith(marker) || marker.startsWith(text);

/** How many characters at the end of text begin marker (at least min, else 0). */
function partialMarker(text: string, marker: string, min: number): number {
  for (let n = Math.min(marker.length - 1, text.length); n >= min; n--) {
    if (marker.startsWith(text.slice(-n))) return n;
  }
  return 0;
}

function pasteText(chunk: string): string {
  return plainKeys(chunk)
    .map((key) => (key === "enter" ? "\n" : key === "tab" ? "\t" : NAMED.has(key) ? "" : key))
    .join("");
}

function typed(chunk: string): string[] {
  const keys = plainKeys(chunk);
  const printable = keys.filter((key) => !NAMED.has(key)).length;
  return printable <= 1 ? keys : [PASTE + pasteText(chunk)];
}

/** One chunk on its own; terminalIo keeps one KeyDecoder so a paste can span chunks. */
export function decodeKeys(chunk: string): string[] {
  return new KeyDecoder().feed(chunk);
}

/**
 * The real terminal: alternate screen, hidden cursor, bracketed paste, raw stdin. close() puts
 * it all back, and so does process exit after a crash. runTui handles SIGTERM and SIGHUP, so it
 * can close the sessions first.
 */
export function terminalIo(): TuiIo {
  const { stdin, stdout } = process;
  let closed = false;
  const restore = () => {
    stdout.write("\x1b[?2004l\x1b[?25h\x1b[?1049l");
    stdin.setRawMode(false);
    stdin.pause();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    process.off("exit", close);
    restore();
  };
  process.on("exit", close);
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
