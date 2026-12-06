import * as fc from "fast-check";
import { useState } from "react";
import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import { press, render } from "../../testing/keys.js";
import { fieldRows, TextField } from "./TextField.js";

function Field({
  initial = "",
  window,
}: {
  readonly initial?: string;
  readonly window?: { readonly width: number; readonly rows: number };
}) {
  const [value, setValue] = useState(initial);
  return <TextField value={value} onChange={setValue} {...(window ? { window } : {})} />;
}

/** A line break or tab draws as a blank, other control characters as ^X. */
const drawn = (c: string) => (c === "\n" || c === "\t" ? " " : c === "\u001b" ? "^[" : c);

describe("TextField", () => {
  it("steps over an emoji in one move and does nothing past either end", async () => {
    const screen = render(<Field initial="😀" />);
    await press(screen, "\u001b[C", "\u001b[D", "\u001b[D", "\u007f", "a");
    expect(screen.lastFrame()).toBe("a😀");
  });

  it("leaves out Ctrl and Alt chords, which belong to the screen", async () => {
    const screen = render(<Field />);
    await press(screen, "\u0001", "\u001bx", "b");
    expect(screen.lastFrame()).toBe("b");
  });

  // #149: a long comment shows the rows around the cursor, not all of them.
  it("shows a window of rows around the cursor, each within the width", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("a", " ", "日", "😀", "é", "word ", "\n", "\t", "\u001b"), {
          maxLength: 300,
        }),
        fc.integer({ min: 2, max: 60 }),
        fc.integer({ min: 1, max: 6 }),
        fc.nat(),
        (parts, width, rows, at) => {
          const chars = [...parts.join("")];
          const cursor = at % (chars.length + 1);
          const shown = fieldRows(chars, cursor, width, rows);
          expect(shown.length).toBeGreaterThan(0);
          expect(shown.length).toBeLessThanOrEqual(rows);
          for (const r of shown) {
            const cells = [...r.before, r.cursor ?? "", ...r.after].join("");
            expect(stringWidth(cells)).toBeLessThanOrEqual(width);
          }
          // The cursor cell is on screen, on the character it stands before.
          const onCursor = shown.filter((r) => r.cursor !== undefined);
          expect(onCursor).toHaveLength(1);
          expect(onCursor[0]!.cursor).toBe(drawn(chars[cursor] ?? " "));
          // With room for every row, the rows are the text in order.
          const all = fieldRows(chars, cursor, width, chars.length + 1);
          expect(all.map((r) => r.before + (r.cursor ?? "") + r.after).join("")).toBe(
            chars.map(drawn).join("") + (cursor === chars.length ? " " : ""),
          );
        },
      ),
    );
  });

  it("starts a new row after a line break in the text being edited", () => {
    expect(
      fieldRows([..."ab\ncd"], 0, 10, 3).map((r) => (r.cursor ?? "") + r.before + r.after),
    ).toEqual(["ab ", "cd"]);
  });

  it("draws the rows of the window and moves it with the cursor", async () => {
    const screen = render(<Field initial="abcdefghij" window={{ width: 4, rows: 2 }} />);
    expect(screen.lastFrame()).toBe("efgh\nij");
    await press(screen, ...Array<string>(7).fill("\u001b[D"));
    expect(screen.lastFrame()).toBe("abcd\nefgh");
  });
});
