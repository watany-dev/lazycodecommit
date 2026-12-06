import { Box, Text } from "ink";
import React, { useState } from "react";
import stringWidth from "string-width";
import { printable } from "../../core/text.js";
import { useKeys } from "../hooks/useKeys.js";

interface Props {
  readonly value: string;
  /** cut: typed or pasted text went past maxLength, and what did not fit was dropped. */
  readonly onChange: (value: string, cut: boolean) => void;
  readonly onSubmit?: (value: string) => void;
  /** In UTF-16 code units, like String.length. */
  readonly maxLength?: number;
  /**
   * Draw the text wrapped at width cells and show at most rows of it around
   * the cursor, so a long text cannot push the screen past the terminal.
   * Without it the text is one Text that Ink wraps as it likes.
   */
  readonly window?: { readonly width: number; readonly rows: number };
}

/**
 * A one-line text box: type at the cursor, ←/→ move it, Backspace deletes
 * before it, Enter submits. It reads keys through useKeys, not Ink's useInput
 * as ink-text-input did: keyStream hands over a chunk ("abc", an IME commit)
 * key by key, and a handler that is a render behind wrote each key over the
 * one before it (#92). The cursor counts code points, so an emoji is one step.
 */
export function TextField({ value, onChange, onSubmit, maxLength = Infinity, window }: Props) {
  const chars = [...value];
  const [offset, setOffset] = useState(chars.length);
  // The value can shrink from outside (a filter cleared, a paste cut short).
  const cursor = Math.min(offset, chars.length);

  useKeys((input, key) => {
    if (key.return) {
      onSubmit?.(value);
      return;
    }
    if (key.leftArrow) setOffset(Math.max(0, cursor - 1));
    else if (key.rightArrow) setOffset(Math.min(chars.length, cursor + 1));
    else if (key.backspace || key.delete) {
      if (cursor === 0) return;
      setOffset(cursor - 1);
      onChange([...chars.slice(0, cursor - 1), ...chars.slice(cursor)].join(""), false);
    } else if (input && !key.ctrl && !key.meta && !key.tab) {
      // Up/Down, Esc, PageUp and the like arrive with no input and belong to the screen.
      const typed = [...oneLine(input)];
      const fits = fit(typed, maxLength - value.length);
      setOffset(cursor + fits.length);
      onChange(
        [...chars.slice(0, cursor), ...fits, ...chars.slice(cursor)].join(""),
        fits.length < typed.length,
      );
    }
  });

  if (window) {
    return (
      <Box flexDirection="column">
        {fieldRows(chars, cursor, window.width, window.rows).map((r) => (
          <Text key={r.start} wrap="truncate">
            {r.before}
            {r.cursor !== undefined && <Text inverse>{r.cursor}</Text>}
            {r.after}
          </Text>
        ))}
      </Box>
    );
  }

  return (
    <Text>
      {chars.slice(0, cursor).join("")}
      <Text inverse>{chars[cursor] ?? " "}</Text>
      {chars.slice(cursor + 1).join("")}
    </Text>
  );
}

/**
 * A paste arrives whole, Enter, Tab and Backspace in it included (keyStream
 * keeps a bracketed paste together). Line breaks and tabs become spaces in the one-line
 * box; other control characters would move the terminal's cursor when drawn.
 */
function oneLine(input: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: finding them is the point
  // oxlint-disable-next-line no-control-regex -- finding them is the point
  return input.replace(/\r\n|[\r\n\t]/g, " ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

/** The leading characters that fit in room code units; a character is never split. */
function fit(chars: readonly string[], room: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const c of chars) {
    used += c.length;
    if (used > room) break;
    out.push(c);
  }
  return out;
}

/** One drawn row of a windowed field: the text around the cursor cell, if the cursor is on it. */
interface FieldRow {
  /** The index of the row's first character. */
  readonly start: number;
  readonly before: string;
  readonly cursor: string | undefined;
  readonly after: string;
}

/**
 * chars cut into rows of at most width cells (a character is never split)
 * and at line breaks, with a blank cell for a cursor past the end, and the
 * rows that show: at most rows of them, the cursor's row last unless the text
 * starts above it.
 */
export function fieldRows(
  chars: readonly string[],
  cursor: number,
  width: number,
  rows: number,
): FieldRow[] {
  // A text to edit (a comment, a draft) can hold line breaks and tabs, which
  // typing cannot: a break ends its row, and both draw as one blank cell.
  const cells = (cursor === chars.length ? [...chars, " "] : chars).map((c) =>
    c === "\n" || c === "\t" ? " " : printable(c),
  );
  const starts = [0];
  let used = 0;
  cells.forEach((c, i) => {
    const w = stringWidth(c);
    if ((used + w > width && used > 0) || chars[i - 1] === "\n") {
      starts.push(i);
      used = 0;
    }
    used += w;
  });
  const cursorRow = starts.findLastIndex((start) => start <= cursor);
  const first = Math.max(0, cursorRow - rows + 1);
  return starts.slice(first, first + rows).map((start, i) => {
    const end = starts[first + i + 1] ?? cells.length;
    const row = cells.slice(start, end);
    const at = first + i === cursorRow ? cursor - start : row.length;
    return {
      start,
      before: row.slice(0, at).join(""),
      cursor: row[at],
      after: row.slice(at + 1).join(""),
    };
  });
}
