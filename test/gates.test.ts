import { describe, expect, test } from "bun:test";
import { answerable, type Gate, menuFor, pressKey, visible } from "../src/run/gates.ts";

const gate = (over: Partial<Gate> = {}): Gate => ({
  type: "approval-requested",
  id: "g1",
  kind: "patch",
  summary: "Write x",
  raw: null,
  options: ["accept", "acceptForSession", "decline", "cancel"],
  ...over,
});
const at = (code: number) => String.fromCodePoint(code);

describe("pressKey", () => {
  test("ignores a key that is not mapped", () => {
    expect(pressKey(gate(), "x")).toEqual({ type: "ignore" });
  });

  test("ignores a mapped key the gate does not offer", () => {
    expect(pressKey(gate({ options: ["accept", "decline"] }), "s")).toEqual({ type: "ignore" });
  });

  test("answers an offered key at once on a plain gate", () => {
    expect(pressKey(gate(), "a")).toEqual({ type: "answer", decision: "accept" });
  });

  test("asks for a second key before it approves a confirm gate", () => {
    expect(pressKey(gate({ confirm: true }), "a")).toEqual({
      type: "confirm",
      key: "a",
      line: "  this one needs a second key: press a again to approve",
    });
  });

  test("answers when the armed key is pressed again", () => {
    expect(pressKey(gate({ confirm: true }), "a", "a")).toEqual({
      type: "answer",
      decision: "accept",
    });
  });

  test("disarms on any other key and does not apply it", () => {
    expect(pressKey(gate({ confirm: true }), "d", "a")).toEqual({ type: "disarm" });
  });

  test("never asks to confirm a decline on a confirm gate", () => {
    expect(pressKey(gate({ confirm: true }), "d")).toEqual({ type: "answer", decision: "decline" });
  });
});

describe("visible", () => {
  test("escapes a control character as hex", () => {
    expect(visible(at(0x07))).toBe("\\x07");
  });

  test("escapes a newline so the summary stays on one line", () => {
    expect(visible(`a${at(0x0a)}b`)).toBe("a\\x0ab");
  });

  test("escapes a bidi override", () => {
    expect(visible(at(0x202e))).toBe("<U+202E>");
  });

  test("escapes a zero-width space", () => {
    expect(visible(at(0x200b))).toBe("<U+200B>");
  });

  test("escapes a line separator", () => {
    expect(visible(at(0x2028))).toBe("<U+2028>");
  });

  test("leaves plain text alone", () => {
    expect(visible("rm -rf build")).toBe("rm -rf build");
  });
});

describe("answerable", () => {
  test("is false for kind other", () => {
    expect(answerable(gate({ kind: "other" }))).toBe(false);
  });

  test("is false with no options", () => {
    expect(answerable(gate({ options: [] }))).toBe(false);
  });

  test("is true for a known kind with options", () => {
    expect(answerable(gate())).toBe(true);
  });
});

describe("menuFor", () => {
  test("shows no [s] when the gate does not offer session approval", () => {
    expect(menuFor(["accept", "decline", "cancel"])).toBe(
      "  [a] approve  [d] deny  [c] cancel turn",
    );
  });
});
