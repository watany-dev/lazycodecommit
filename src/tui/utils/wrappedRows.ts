import wrapAnsi from "wrap-ansi";

/** The rows `text` takes at `width`, wrapped the way Ink wraps a Text. */
export function wrappedRows(text: string, width: number): number {
  if (!text) return 0;
  return wrapAnsi(text, width, { trim: false, hard: true }).split("\n").length;
}
