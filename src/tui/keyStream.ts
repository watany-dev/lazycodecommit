import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

// One key: a CSI or SS3 sequence, Alt plus a key, a lone Esc, or one code point.
// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal input is control characters
// oxlint-disable-next-line no-control-regex -- terminal input is control characters
const KEY = /\u001b\[[0-?]*[ -/]*[@-~]|\u001bO.|\u001b[\s\S]|[\s\S]/gu;

export function splitKeys(chunk: string): string[] {
  return chunk.match(KEY) ?? [];
}

// Bracketed paste: with it on, the terminal wraps pasted text in these markers.
const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

/**
 * How reads reach the app: key by key, except a bracketed paste, which stays
 * whole (as Ink documents) so a text field takes it at once, line breaks as
 * text. Telling a paste by its length took typed-ahead text and its Enter for
 * one (#137). A paste can span reads; the reader holds it until its end marker.
 */
export function keyReader(): (text: string) => string[] {
  let held = "";
  return (text) => {
    const out: string[] = [];
    let rest = held + text;
    for (;;) {
      const start = rest.indexOf(PASTE_START);
      if (start < 0) {
        // A read can end inside the start marker. A lone Esc is not held: it is the Esc key.
        held = partialStart(rest);
        return [...out, ...splitKeys(rest.slice(0, rest.length - held.length))];
      }
      out.push(...splitKeys(rest.slice(0, start)));
      const end = rest.indexOf(PASTE_END, start);
      if (end < 0) {
        held = rest.slice(start);
        return out;
      }
      const paste = rest.slice(start + PASTE_START.length, end);
      if (paste) out.push(paste);
      rest = rest.slice(end + PASTE_END.length);
    }
  };
}

function partialStart(text: string): string {
  for (let n = PASTE_START.length - 1; n >= 2; n--)
    if (text.endsWith(PASTE_START.slice(0, n))) return PASTE_START.slice(0, n);
  return "";
}

type Source = NodeJS.ReadStream;

/**
 * Stdin for Ink that hands over one key per read, and the next only after the
 * app has re-rendered for it. Ink passes a whole chunk to useInput as one input, so
 * a burst ("jjj" from key repeat, or keys queued over a slow link such as
 * CloudShell's) counted as one key or none, and a key that arrived before the
 * re-render reached the previous render's handler.
 */
export function keyStream(source: Source, terminal: { write(s: string): unknown }): Source {
  const queue: string[] = [];
  let waiting = false;
  const stream = new Readable({ objectMode: true, read() {} });
  const next = () => {
    const key = queue.shift();
    if (key === undefined) {
      waiting = false;
      return;
    }
    waiting = true;
    stream.push(key);
    // Ordered by the event loop, not by time: the key is read and handled on
    // this turn, and React commits the render it causes in a microtask, before
    // any timer (patches/ink@6.8.0.patch gives a key's updates discrete
    // priority; at default priority React's scheduler could put the commit
    // past the next key on a slow machine). useKeys (hooks/useKeys.tsx) makes
    // that commit enough. A fixed gap (16 ms) was too short under load.
    setTimeout(next, 0);
  };
  // A read can end inside a character's UTF-8 bytes; the decoder keeps them for the next one.
  const decoder = new StringDecoder("utf8");
  const read = keyReader();
  const onData = (data: Buffer | string) => {
    queue.push(...read(typeof data === "string" ? data : decoder.write(data)));
    if (!waiting) next();
  };
  return Object.assign(stream, {
    isTTY: source.isTTY,
    setRawMode(mode: boolean) {
      source.setRawMode(mode);
      // On only while a screen reads keys, so a shell or editor run between screens gets plain pastes.
      terminal.write(mode ? "\u001b[?2004h" : "\u001b[?2004l");
      return this;
    },
    setEncoding() {
      return this;
    },
    // Ink refs stdin while some useInput is active: read the terminal only then,
    // so a prompt or editor run between screens keeps its input.
    ref() {
      source.on("data", onData);
      // unref paused it, and a "data" listener does not undo an explicit pause:
      // the next screen would read nothing, and Node would exit on an idle loop.
      source.resume();
      source.ref();
      return this;
    },
    unref() {
      source.off("data", onData);
      source.pause();
      source.unref();
      return this;
    },
  }) as unknown as Source;
}
