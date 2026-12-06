import { PassThrough } from "node:stream";
import * as fc from "fast-check";
import { render, Text } from "ink";
import type React from "react";
import { useEffect, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { CommentInput } from "./components/CommentInput.js";
import { FilterLine, useFilter } from "./components/FilterLine.js";
import { TextField } from "./components/TextField.js";
import { KeysProvider, useKeys } from "./hooks/useKeys.js";
import { keyReader, keyStream, splitKeys } from "./keyStream.js";

describe("splitKeys", () => {
  it("splits a burst into keys, keeping escape sequences whole", () => {
    expect(splitKeys("jj\u001b[Ak\u001bOPq\u001bx\u001b")).toEqual([
      "j",
      "j",
      "\u001b[A",
      "k",
      "\u001bOP",
      "q",
      "\u001bx",
      "\u001b",
    ]);
    expect(splitKeys("\u001b[1;5C😀\r")).toEqual(["\u001b[1;5C", "😀", "\r"]);
  });

  it("loses and adds nothing, whatever the input", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (s) => {
        expect(splitKeys(s).join("")).toBe(s);
      }),
      { numRuns: 2000 },
    );
  });
});

describe("keyReader", () => {
  const PASTE_START = "\u001b[200~";
  const PASTE_END = "\u001b[201~";

  it("hands over typing key by key, however long, Enter and Tab included", () => {
    // Keys queued over a slow link, or an IME commit and Enter, arrive in one read (#137).
    expect(keyReader()("first draft\r")).toEqual([..."first draft", "\r"]);
    expect(keyReader()("日本語のコメントです\t")).toEqual([..."日本語のコメントです", "\t"]);
    expect(keyReader()("jjjjjjjjj\u001b[Ak")).toHaveLength(11);
  });

  it("keeps a bracketed paste whole, and the keys around it apart", () => {
    expect(keyReader()(`a${PASTE_START}line one\rline two${PASTE_END}\r`)).toEqual([
      "a",
      "line one\rline two",
      "\r",
    ]);
  });

  it("keeps a paste that spans reads whole, even with its end marker split", () => {
    const read = keyReader();
    expect(read(`${PASTE_START}first `)).toEqual([]);
    expect(read("half\u001b[20")).toEqual([]);
    expect(read(`1~x`)).toEqual(["first half", "x"]);
  });

  it("keeps a paste whole when its start marker is split across reads", () => {
    const read = keyReader();
    expect(read("a\u001b[20")).toEqual(["a"]);
    expect(read("0~x\ry")).toEqual([]);
    expect(read(PASTE_END)).toEqual(["x\ry"]);
    // What looked like a marker's start but was not goes on as keys.
    expect(read("\u001b[2")).toEqual([]);
    expect(read("~")).toEqual(["\u001b[2~"]);
    expect(read("j\u001b")).toEqual(["j", "\u001b"]);
  });

  it("drops an empty paste", () => {
    expect(keyReader()(`${PASTE_START}${PASTE_END}j`)).toEqual(["j"]);
  });
});

function Counter() {
  const [count, setCount] = useState(0);
  const [typed, setTyped] = useState("");
  // Updates from this render's values, as the screens do: a key handled by a
  // stale handler is lost.
  useKeys((input, key) => {
    if (input === "j") setCount(count + 1);
    else if (key.upArrow) setCount(count + 100);
    else setTyped(typed + input);
  });
  return <Text>{`count=${count} typed=${typed}`}</Text>;
}

function terminal() {
  const source = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: vi.fn(),
    ref: vi.fn(),
    unref: vi.fn(),
  });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
  let frame = "";
  stdout.on("data", (d) => {
    frame = String(d);
  });
  // Where keyStream switches the terminal's modes, apart from Ink's frames.
  const modes = { write: vi.fn() };
  return { source, stdout, modes, frame: () => frame };
}

describe("keyStream", () => {
  it("gives each key of a burst to the handler of the render before it", async () => {
    const t = terminal();
    const stdin = keyStream(t.source as unknown as NodeJS.ReadStream, t.modes);
    const app = render(
      <KeysProvider>
        <Counter />
      </KeysProvider>,
      {
        stdin,
        stdout: t.stdout as unknown as NodeJS.WriteStream,
        debug: true,
      },
    );
    t.source.write("jjjjj\u001b[Ajjxy");
    await vi.waitFor(() => expect(t.frame()).toContain("count=107 typed=xy"), { timeout: 2000 });
    // Input after the queue has drained starts it again.
    await new Promise((r) => setTimeout(r, 50));
    t.source.write(Buffer.from("j"));
    await vi.waitFor(() => expect(t.frame()).toContain("count=108"), { timeout: 2000 });
    app.unmount();
    expect(t.source.setRawMode).toHaveBeenCalledWith(true);
    expect(t.source.unref).toHaveBeenCalled();
  });

  it("turns bracketed paste on with raw mode and off again with it", async () => {
    const t = terminal();
    const app = render(
      <KeysProvider>
        <Counter />
      </KeysProvider>,
      {
        stdin: keyStream(t.source as unknown as NodeJS.ReadStream, t.modes),
        stdout: t.stdout as unknown as NodeJS.WriteStream,
        debug: true,
      },
    );
    await vi.waitFor(() => expect(t.modes.write).toHaveBeenCalledWith("\u001b[?2004h"));
    app.unmount();
    expect(t.modes.write).toHaveBeenLastCalledWith("\u001b[?2004l");
  });

  it("keeps a character whose UTF-8 bytes arrive in two reads", async () => {
    const t = terminal();
    const stdin = keyStream(t.source as unknown as NodeJS.ReadStream, t.modes);
    const app = render(
      <KeysProvider>
        <Counter />
      </KeysProvider>,
      { stdin, stdout: t.stdout as unknown as NodeJS.WriteStream, debug: true },
    );
    // 日 is three bytes and 本 three more: the first read ends inside 本.
    const bytes = Buffer.from("日本");
    t.source.write(bytes.subarray(0, 4));
    await new Promise((r) => setTimeout(r, 20));
    t.source.write(bytes.subarray(4));
    await vi.waitFor(() => expect(t.frame()).toContain("typed=日本"), { timeout: 2000 });
    app.unmount();
  });

  it("takes a lone Esc and the key after it as two keys", async () => {
    // Ink holds a lone Esc until the next turn, to tell it from the start of a
    // sequence; the next key must not reach it in time to make an Alt chord.
    const t = terminal();
    const stdin = keyStream(t.source as unknown as NodeJS.ReadStream, t.modes);
    const seen: string[] = [];
    function Recorder() {
      useKeys((input, key) => {
        seen.push(key.escape ? "esc" : key.meta ? `alt+${input}` : input);
      });
      return <Text>ready</Text>;
    }
    const app = render(
      <KeysProvider>
        <Recorder />
      </KeysProvider>,
      { stdin, stdout: t.stdout as unknown as NodeJS.WriteStream, debug: true },
    );
    t.source.write("\u001b");
    t.source.write("j");
    await vi.waitFor(() => expect(seen).toEqual(["esc", "j"]), { timeout: 2000 });
    app.unmount();
  });

  it("reads the terminal again for the next screen after one has closed", async () => {
    // The top-level views are one render each, all on the same process.stdin.
    const t = terminal();
    const options = { stdout: t.stdout as unknown as NodeJS.WriteStream, debug: true };
    const first = render(
      <KeysProvider>
        <Counter />
      </KeysProvider>,
      { ...options, stdin: keyStream(t.source as unknown as NodeJS.ReadStream, t.modes) },
    );
    t.source.write("j");
    await vi.waitFor(() => expect(t.frame()).toContain("count=1"), { timeout: 2000 });
    first.unmount();
    const second = render(
      <KeysProvider>
        <Counter />
      </KeysProvider>,
      { ...options, stdin: keyStream(t.source as unknown as NodeJS.ReadStream, t.modes) },
    );
    await vi.waitFor(() => expect(t.frame()).toContain("count=0"), { timeout: 2000 });
    t.source.write("jj");
    await vi.waitFor(() => expect(t.frame()).toContain("count=2"), { timeout: 2000 });
    second.unmount();
  });

  it("stops reading the terminal while no screen takes input", async () => {
    const t = terminal();
    const stdin = keyStream(t.source as unknown as NodeJS.ReadStream, t.modes);
    stdin.ref();
    stdin.unref();
    expect(t.source.listenerCount("data")).toBe(0);
    expect(stdin.setEncoding("utf8")).toBe(stdin);
  });
});

// The path a key takes in the app (index.tsx): terminal, keyStream, Ink, KeysProvider.
function mount(node: React.ReactNode) {
  const t = terminal();
  const app = render(<KeysProvider>{node}</KeysProvider>, {
    stdin: keyStream(t.source as unknown as NodeJS.ReadStream, t.modes),
    stdout: t.stdout as unknown as NodeJS.WriteStream,
    debug: true,
  });
  return { ...t, app };
}

describe("text fields behind keyStream", () => {
  const comment = (onSubmit = vi.fn()) =>
    mount(
      <CommentInput
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        isPosting={false}
        error={null}
        onClearError={vi.fn()}
      />,
    );

  it("keeps every key of a chunk typed into the comment box", async () => {
    // A burst over a slow link (CloudShell), or an IME commit of several characters.
    const t = comment();
    t.source.write("abc");
    await vi.waitFor(() => expect(t.frame()).toContain("> abc"), { timeout: 2000 });
    t.source.write("日本語");
    await vi.waitFor(() => expect(t.frame()).toContain("> abc日本語"), { timeout: 2000 });
    t.app.unmount();
  });

  it("keeps every key of a chunk on a machine too slow for React's time slice", async () => {
    // React's scheduler gives up its turn after 5 ms. A render and its effects
    // that take longer (a loaded CloudShell) used to leave the commit for a later
    // turn, after the next key had reached the handler from before the last one.
    const busy = (ms: number) => {
      const end = performance.now() + ms;
      while (performance.now() < end) {}
    };
    function Slow({ text }: { readonly text: string }) {
      busy(6);
      useEffect(() => busy(6));
      return <Text>{`> ${text}`}</Text>;
    }
    function Box() {
      const [text, setText] = useState("");
      return (
        <>
          <TextField value={text} onChange={setText} />
          <Slow text={text} />
        </>
      );
    }
    const t = mount(<Box />);
    t.source.write("abcdef");
    await vi.waitFor(() => expect(t.frame()).toContain("> abcdef"), { timeout: 2000 });
    t.app.unmount();
  });

  it("posts the whole text when Enter comes in the same chunk", async () => {
    const onSubmit = vi.fn();
    const t = comment(onSubmit);
    t.source.write("LGTM\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("LGTM"), { timeout: 2000 });
    t.app.unmount();
  });

  it("posts on an Enter typed ahead in the same chunk as a long text (#137)", async () => {
    const onSubmit = vi.fn();
    const t = comment(onSubmit);
    t.source.write("typed ahead\r");
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith("typed ahead"), {
      timeout: 2000,
    });
    t.app.unmount();
  });

  it("turns line breaks in a paste into spaces and drops other control characters", async () => {
    // A paste stays whole, Enter and Backspace in it too: they must not
    // land in the one-line box, nor reach the terminal when it is drawn.
    const onSubmit = vi.fn();
    const t = comment(onSubmit);
    t.source.write("\u001b[200~first line\r\nsecond\tline\u007f\u009b2J\u001b[201~");
    await vi.waitFor(() => expect(t.frame()).toContain("> first line second line2J"), {
      timeout: 2000,
    });
    expect(onSubmit).not.toHaveBeenCalled();
    t.app.unmount();
  });

  it("edits at the cursor with keys from one chunk", async () => {
    const t = comment();
    // a b ← ← x → Backspace: "xab" with the cursor after a, then a deleted.
    t.source.write("ab\u001b[D\u001b[Dx\u001b[C\u007f");
    await vi.waitFor(() => expect(t.frame()).toContain("> xb"), { timeout: 2000 });
    t.app.unmount();
  });

  it("keeps every key of a chunk typed into the / filter", async () => {
    function Filter() {
      const state = useFilter();
      useKeys((input, key) => {
        if (!state.handleKey(key) && input === "/") state.start();
      });
      return <FilterLine state={state} />;
    }
    const t = mount(<Filter />);
    t.source.write("/fix");
    await vi.waitFor(() => expect(t.frame()).toContain("/fix"), { timeout: 2000 });
    t.source.write("\r");
    await vi.waitFor(() => expect(t.frame()).toContain("filter: fix"), { timeout: 2000 });
    t.app.unmount();
  });
});
