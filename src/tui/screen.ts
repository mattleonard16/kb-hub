export type TuiIo = {
  size(): { cols: number; rows: number };
  draw(lines: string[]): void;
  keys(): AsyncIterable<string>;
  onResize(listener: () => void): () => void;
  close(): void;
};

const isFinalByte = (ch: string) => ch >= "@" && ch <= "~";

const ARROWS: Record<string, string> = { A: "up", B: "down", C: "right", D: "left" };

/** One chunk of raw stdin to key names. Unknown escape sequences and control bytes are dropped. */
export function decodeKeys(chunk: string): string[] {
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
    else if (ch === "\x03") keys.push("ctrl-c");
    else if (ch === "\x04") keys.push("ctrl-d");
    else if (!/^\p{Cc}$/u.test(ch)) keys.push(ch);
  }
  return keys;
}

const SIGNALS = { SIGTERM: 15, SIGHUP: 1 } as const;

/** The real terminal: alternate screen, hidden cursor, raw stdin. close() puts it all back. */
export function terminalIo(): TuiIo {
  const { stdin, stdout } = process;
  let closed = false;
  const onSignal: Partial<Record<keyof typeof SIGNALS, () => void>> = {};
  const restore = () => {
    stdout.write("\x1b[?25h\x1b[?1049l");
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
  stdout.write("\x1b[?1049h\x1b[?25l");
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return {
    size: () => ({ cols: stdout.columns ?? 80, rows: stdout.rows ?? 24 }),
    draw(lines) {
      stdout.write(`\x1b[H${lines.map((line) => `${line}\x1b[K`).join("\r\n")}`);
    },
    async *keys() {
      for await (const chunk of stdin) yield* decodeKeys(String(chunk));
    },
    onResize(listener) {
      stdout.on("resize", listener);
      return () => stdout.off("resize", listener);
    },
    close,
  };
}
