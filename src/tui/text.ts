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

/** Breaks at spaces; only a word wider than the pane is cut inside. */
function wrapLine(line: string, cols: number): string[] {
  const rows: string[] = [];
  let current = "";
  for (const word of line.split(/(?<= )/)) {
    if (width((current + word).trimEnd()) <= cols) {
      current += word;
      continue;
    }
    if (current) rows.push(current.trimEnd());
    let rest = word;
    while (width(rest.trimEnd()) > cols) {
      const head = cut(rest, cols) || ([...graphemes.segment(rest)][0]?.segment ?? rest);
      rows.push(head);
      rest = rest.slice(head.length);
    }
    current = rest;
  }
  rows.push(current.trimEnd());
  return rows;
}

export function wrap(text: string, cols: number): string[] {
  if (cols <= 0) return [];
  return text.split("\n").flatMap((line) => wrapLine(visible(line), cols));
}
