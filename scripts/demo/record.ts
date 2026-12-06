// Records the README's demo: lazycc on a pseudo-terminal against the stand-in
// CodeCommit, seeded with a made-up shop (seed.mjs), written as an asciicast v2
// file that render.mjs turns into a GIF. Usage: bun scripts/demo/record.ts <out.cast>
// (after bun run build). `bun run demo` records and renders docs/demo.gif.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, Tty } from "../../e2e/harness/tty.js";
import { startMockServer } from "../realcheck/mock-server.mjs";
import { DEMO_REPOS, DEMO_USERS, seed } from "./seed.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const out = process.argv[2];
if (!out) {
  console.error("usage: bun scripts/demo/record.ts <out.cast>");
  process.exit(2);
}
const COLS = 100;
const ROWS = 24;

const dir = mkdtempSync(join(tmpdir(), "lazycc-demo-"));
const server = await startMockServer(join(dir, "git"), { users: DEMO_USERS });
await seed({
  url: server.url,
  gitRoot: join(dir, "git"),
  work: join(dir, "work"),
  setLag: server.setLag,
});

for (const sub of ["home", "config/lazycc", "state"])
  mkdirSync(join(dir, sub), { recursive: true });
writeFileSync(join(dir, "config/lazycc/config.json"), JSON.stringify({ repos: DEMO_REPOS }));

const tty = new Tty({
  command: "node",
  args: [join(ROOT, "dist/cli.mjs")],
  cols: COLS,
  rows: ROWS,
  cwd: join(dir, "home"),
  env: {
    PATH: process.env["PATH"],
    HOME: join(dir, "home"),
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    LANG: "C.UTF-8",
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    AWS_ACCESS_KEY_ID: "AKIDSAM",
    AWS_SECRET_ACCESS_KEY: "demo",
    AWS_REGION: "us-east-1",
    AWS_ENDPOINT_URL: server.url,
    AWS_CONFIG_FILE: "/dev/null",
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
  },
});

// Output with the time it arrived, polled from what the harness has read so far.
const started = Date.now();
const events: [number, "o", string][] = [];
let taken = 0;
const poll = setInterval(() => {
  if (tty.raw.length > taken) {
    events.push([(Date.now() - started) / 1000, "o", tty.raw.slice(taken)]);
    taken = tty.raw.length;
  }
}, 10);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Presses a key the viewer should see land, then lets the screen sit. */
const key = async (k: string, pause = 700) => {
  await tty.write(k);
  await tty.settle(120);
  await sleep(pause);
};
const type = async (text: string) => {
  for (const ch of text) {
    await tty.write(ch);
    await sleep(55);
  }
  await sleep(400);
};

try {
  await tty.waitFor("Retry payment capture");
  await tty.settle();
  await sleep(2200);
  // Your own PRs, then back to the inbox.
  await key(KEY.tab, 1500);
  await key(KEY.tab, 900);
  await key(KEY.enter, 0);
  await tty.waitFor("capture.ts");
  await tty.settle();
  await sleep(2000);
  await key("n", 1200);
  await key("]", 80);
  await key("c", 500);
  for (let i = 0; i < 8; i++) await key("j", 90);
  await sleep(500);
  await key("C", 500);
  await type("Cap this at 2s and add jitter?");
  await key(KEY.enter, 1600);
  await key("a", 1100);
  await key("y", 1800);
  await key(KEY.esc, 2000);
  await key("q", 300);
} finally {
  await sleep(200);
  clearInterval(poll);
  tty.kill();
  server.close();
  const header = { version: 2, width: COLS, height: ROWS, env: { TERM: "xterm-256color" } };
  writeFileSync(out, [header, ...events].map((e) => JSON.stringify(e)).join("\n") + "\n");
  rmSync(dir, { recursive: true, force: true });
}
