import type { AgentEvent } from "../drivers/types.ts";

export type Gate = Extract<AgentEvent, { type: "approval-requested" }>;

export const KEYS: [key: string, decision: string, label: string][] = [
  ["a", "accept", "approve"],
  ["s", "acceptForSession", "approve for session"],
  ["d", "decline", "deny"],
  ["c", "cancel", "cancel turn"],
];
const CHOICES: Record<string, string> = Object.fromEntries(KEYS.map(([k, d]) => [k, d]));
const SENT: Record<string, string> = {
  accept: "approved",
  acceptForSession: "approved for this session",
  decline: "denied",
  cancel: "turn cancelled",
};

export function menuFor(options: unknown[]): string {
  return `  ${KEYS.filter(([, d]) => options.includes(d))
    .map(([k, , label]) => `[${k}] ${label}`)
    .join("  ")}`;
}

// Control characters, newlines, Unicode format characters (bidi overrides, zero-width) and
// line separators can hide or reorder part of a command the person approves, so a gate shows
// each of them escaped, on one line.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
const HIDDEN = /[\x00-\x1f\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/gu;

export function visible(text: string): string {
  return text.replace(HIDDEN, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    const hex = code.toString(16).toUpperCase();
    return code <= 0xff
      ? `\\x${hex.toLowerCase().padStart(2, "0")}`
      : `<U+${hex.padStart(4, "0")}>`;
  });
}

export function gateLine(gate: Gate): string {
  return `▲ GATE ${gate.kind}: ${visible(gate.summary)}`;
}

/** False for a request type Baton cannot answer: the turn is cancelled instead. */
export function answerable(gate: Gate): boolean {
  return gate.kind !== "other" && gate.options.length > 0;
}

export function answerLine(decision: string): string {
  return `  → ${SENT[decision] ?? decision}`;
}

export type GateStep =
  | { type: "answer"; decision: string }
  | { type: "confirm"; key: string; line: string }
  | { type: "disarm" }
  | { type: "ignore" };

/** One key press at a gate. `armed` is the key a pending second-key confirm waits for. */
export function pressKey(
  gate: Pick<Gate, "options" | "confirm">,
  key: string,
  armed?: string,
): GateStep {
  if (armed !== undefined) {
    const pending = CHOICES[armed];
    return key === armed && pending !== undefined
      ? { type: "answer", decision: pending }
      : { type: "disarm" };
  }
  const decision = CHOICES[key];
  if (decision === undefined || !gate.options.includes(decision)) return { type: "ignore" };
  if (gate.confirm && decision.startsWith("accept")) {
    return {
      type: "confirm",
      key,
      line: `  this one needs a second key: press ${key} again to approve`,
    };
  }
  return { type: "answer", decision };
}
