import { visible } from "../run/gates.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const width = (text: string): number => Bun.stringWidth(text);

function cut(text: string, cols: number): string {
  let out = "";
  for (const { segment } of graphemes.segment(text)) {
    if (width(out + segment) > cols) break;
    out += segment;
  }
  return out;
}

/** Agent text is escaped here, so a pane never holds a raw control or format character. */
export function fit(text: string, cols: number): string {
  if (cols <= 0) return "";
  const shown = visible(text);
  const w = width(shown);
  if (w <= cols) return shown + " ".repeat(cols - w);
  const head = `${cut(shown, cols - 1)}…`;
  return head + " ".repeat(Math.max(0, cols - width(head)));
}

function wrapLine(line: string, cols: number): string[] {
  const rows: string[] = [];
  let current = "";
  for (const { segment } of graphemes.segment(line)) {
    if (current !== "" && width(current + segment) > cols) {
      rows.push(current);
      current = segment;
    } else {
      current += segment;
    }
  }
  rows.push(current);
  return rows;
}

export function wrap(text: string, cols: number): string[] {
  if (cols <= 0) return [];
  return text.split("\n").flatMap((line) => wrapLine(visible(line), cols));
}
