#!/usr/bin/env node
// Turns record.ts's asciicast into the README's GIF: replays it in xterm.js in a
// headless Chromium, takes a frame whenever the screen changed, and has ffmpeg
// join the frames with their real durations.
// Needs Playwright with Chromium, and ffmpeg. Usage: node scripts/demo/render.mjs in.cast out.gif
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [castPath, gifPath] = process.argv.slice(2);
if (!castPath || !gifPath) {
  console.error("usage: node scripts/demo/render.mjs <in.cast> <out.gif>");
  process.exit(2);
}
const require = createRequire(import.meta.url);
// Not a dependency: it is only needed here, and its browser is large. Use any install.
const { chromium } = require("playwright");

const [header, ...events] = readFileSync(castPath, "utf8").trim().split("\n").map(JSON.parse);
// Output that arrives within one frame of the last is drawn in the same frame.
const FRAME = 0.05;
const HOLD_END = 2.5;
const frames = [];
for (const [t, , data] of events) {
  const last = frames.at(-1);
  if (last && t - last.t < FRAME) last.data += data;
  else frames.push({ t, data });
}

const theme = {
  background: "#0f141a",
  foreground: "#d6dde6",
  cursor: "#0f141a",
  black: "#1c232c",
  red: "#ff7b72",
  green: "#7ee787",
  yellow: "#e3b341",
  blue: "#79c0ff",
  magenta: "#d2a8ff",
  cyan: "#56d4dd",
  white: "#d6dde6",
  brightBlack: "#6e7681",
  brightRed: "#ffa198",
  brightGreen: "#aff5b4",
  brightYellow: "#f2cc60",
  brightBlue: "#a5d6ff",
  brightMagenta: "#e2c5ff",
  brightCyan: "#b3f0ff",
  brightWhite: "#ffffff",
};

const xtermDir = join(require.resolve("@xterm/xterm/package.json"), "..");
const dir = mkdtempSync(join(tmpdir(), "lazycc-demo-frames-"));
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  // Built from xterm.js's own files and a function, with no HTML string to inject into.
  await page.addStyleTag({ path: join(xtermDir, "css/xterm.css") });
  await page.addScriptTag({ path: join(xtermDir, "lib/xterm.js") });
  await page.evaluate(
    ({ cols, rows, colors }) => {
      document.body.style.cssText = `margin: 0; background: ${colors.background}`;
      const box = document.createElement("div");
      box.id = "t";
      box.style.cssText = `display: inline-block; padding: 14px 16px; background: ${colors.background}`;
      document.body.append(box);
      const term = new window.Terminal({
        cols,
        rows,
        fontFamily: "'JetBrains Mono', 'DejaVu Sans Mono', 'Noto Color Emoji', monospace",
        fontSize: 14,
        lineHeight: 1.15,
        cursorBlink: false,
        cursorStyle: "bar",
        cursorInactiveStyle: "none",
        allowProposedApi: true,
        theme: colors,
      });
      term.open(box);
      window.feed = (data) => new Promise((r) => term.write(data, r));
    },
    { cols: header.width, rows: header.height, colors: theme },
  );
  await page.evaluate(() => document.fonts.ready);
  const el = await page.$("#t");
  const list = [];
  for (const [i, f] of frames.entries()) {
    await page.evaluate((d) => window.feed(d), f.data);
    // Two animation frames: xterm.js paints on the next one.
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    );
    const file = join(dir, `${String(i).padStart(5, "0")}.png`);
    await el.screenshot({ path: file });
    const next = frames[i + 1]?.t ?? f.t + HOLD_END;
    list.push(`file '${file}'`, `duration ${(next - f.t).toFixed(3)}`);
  }
  list.push(list.at(-2));
  writeFileSync(join(dir, "list.txt"), `${list.join("\n")}\n`);
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    join(dir, "list.txt"),
    "-vf",
    "split[a][b];[a]palettegen=max_colors=64:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle",
    "-fps_mode",
    "vfr",
    gifPath,
  ]);
} finally {
  await browser.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`${gifPath}: ${frames.length} frames`);
