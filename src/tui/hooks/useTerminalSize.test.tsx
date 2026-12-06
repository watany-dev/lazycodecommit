import { PassThrough } from "node:stream";
import { render, Text } from "ink";
import { describe, expect, it } from "vitest";
import { useTerminalSize } from "./useTerminalSize.js";

function Size() {
  const { columns, rows } = useTerminalSize();
  return <Text>{`${columns}x${rows}`}</Text>;
}

function mount(size: { columns?: number; rows?: number }) {
  const stdout = Object.assign(new PassThrough(), { isTTY: true, ...size });
  let frame = "";
  stdout.on("data", (d) => {
    frame = String(d);
  });
  const app = render(<Size />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
    patchConsole: false,
  });
  return { stdout, app, frame: () => frame.trim() };
}

describe("useTerminalSize", () => {
  it("reads the terminal's size", () => {
    const { app, frame } = mount({ columns: 120, rows: 40 });
    expect(frame()).toBe("120x40");
    app.unmount();
  });

  it("falls back to 80x24 when the size is unknown", () => {
    const { app, frame } = mount({});
    expect(frame()).toBe("80x24");
    app.unmount();
  });

  it("re-renders on a resize, without a key", async () => {
    const { stdout, app, frame } = mount({ columns: 120, rows: 40 });
    Object.assign(stdout, { columns: 70, rows: 14 });
    stdout.emit("resize");
    await new Promise((r) => setTimeout(r, 0));
    expect(frame()).toBe("70x14");
    app.unmount();
  });

  it("stops listening once unmounted", () => {
    const { stdout, app } = mount({ columns: 120, rows: 40 });
    app.unmount();
    expect(stdout.listenerCount("resize")).toBe(0);
  });
});
