import { visible } from "../run/gates.ts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const width = (text: string): number => Bun.stringWidth(text);

export function cut(text: string, cols: number): string {
  let out = "";
  for (const { segment } of graphemes.segment(text)) {
    if (width(out + segment) > cols) break;
    out += segment;
  }
  return out;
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
