import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import xterm from "@xterm/headless";

const PTY = fileURLToPath(new URL("./ptyrelay.py", import.meta.url));
const WAIT_MS = Number(process.env["E2E_WAIT_MS"] ?? "10000");

/** Bytes for the keys a scenario presses by name; anything else is typed as is. */
export const KEY = {
  enter: "\r",
  esc: "\x1b",
  tab: "\t",
  backspace: "\x7f",
  left: "\x1b[D",
  ctrlC: "\x03",
} as const;

type Match = string | RegExp | ((screen: string) => boolean);

interface Exit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface TtyOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly cols?: number;
  readonly rows?: number;
}

const matches = (screen: string, m: Match) =>
  typeof m === "string" ? screen.includes(m) : m instanceof RegExp ? m.test(screen) : m(screen);

const describe = (m: Match) => (typeof m === "function" ? "the condition" : String(m));

/**
 * A program on a pseudo-terminal whose output goes through a terminal emulator
 * (xterm.js), so a scenario reads the screen a person would see: what is drawn
 * where, after every cursor move, erase and alternate screen switch.
 */
export class Tty {
  /** Everything the program wrote, escapes included. */
  raw = "";
  /** Window titles the program set through OSC 0 or 2. */
  readonly titles: string[] = [];
  readonly exited: Promise<Exit>;
  private readonly term: xterm.Terminal;
  private readonly child: ChildProcess;
  private parsed: Promise<void> = Promise.resolve();
  private exit: Exit | undefined;

  constructor(options: TtyOptions) {
    const cols = options.cols ?? 100;
    const rows = options.rows ?? 30;
    this.term = new xterm.Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
    this.term.onTitleChange((t) => this.titles.push(t));
    this.child = spawn(
      "python3",
      ["-I", PTY, String(rows), String(cols), options.command, ...options.args],
      { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    this.child.stderr?.on("data", (d: Buffer) => (stderr += d));
    // A read can end inside a character: the decoder keeps its first bytes for the next one.
    const decoder = new StringDecoder("utf8");
    this.child.stdout?.on("data", (d: Buffer) => {
      this.raw += decoder.write(d);
      const bytes = new Uint8Array(d);
      this.parsed = this.parsed.then(() => new Promise((r) => this.term.write(bytes, r)));
    });
    // A write after the program ended fails with EPIPE; the exit says why.
    this.child.stdin?.on("error", () => {});
    this.exited = new Promise((resolve) => {
      this.child.on("error", (e) => {
        stderr += `${e.message} (python3 runs the pseudo-terminal)`;
      });
      this.child.on("close", (code, signal) => {
        if (stderr) this.raw += `\n[pty stderr] ${stderr}`;
        this.exit = { code, signal };
        resolve(this.exit);
      });
    });
  }

  get cols(): number {
    return this.term.cols;
  }

  get rows(): number {
    return this.term.rows;
  }

  /** The visible rows, trailing blanks trimmed. */
  lines(): string[] {
    const buffer = this.term.buffer.active;
    return Array.from(
      { length: this.term.rows },
      (_, i) => buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? "",
    );
  }

  screen(): string {
    return this.lines().join("\n");
  }

  /** Rows that continue the row above because it ran past the right edge (the spec wants none). */
  wrappedRows(): number[] {
    const buffer = this.term.buffer.active;
    return Array.from({ length: this.term.rows }, (_, i) => i).filter(
      (i) => buffer.getLine(buffer.viewportY + i)?.isWrapped,
    );
  }

  /**
   * Moves the cursor (a row starting with ">") to the first row containing the
   * text, with < then j: for lists whose order this test does not fix.
   */
  async moveTo(text: string): Promise<void> {
    const onIt = () => this.lines().some((l) => /^\s*>/.test(l) && l.includes(text));
    await this.press("<");
    for (let i = 0; i < this.rows && !onIt(); i++) await this.press("j");
    if (!onIt()) throw this.failure(`has no row with ${text} to move to`);
  }

  /** Writes the bytes in one write: the program reads them as one burst. */
  async write(data: string | Uint8Array): Promise<void> {
    await new Promise<void>((resolve, reject) =>
      this.child.stdin?.write(data, (e) => (e ? reject(e) : resolve())),
    );
  }

  /** Presses each key in its own write, waiting for the screen to settle between them. */
  async press(...keys: string[]): Promise<void> {
    for (const key of keys) {
      await this.write(key);
      await this.settle();
    }
  }

  async resize(cols: number, rows: number): Promise<void> {
    await this.parsed;
    this.term.resize(cols, rows);
    const control = this.child.stdio[3] as NodeJS.WritableStream;
    control.write(`${rows} ${cols}\n`);
  }

  /** Waits until the screen matches, or fails with the screen it shows instead. */
  async waitFor(m: Match, timeout = WAIT_MS): Promise<string> {
    const deadline = Date.now() + timeout;
    for (;;) {
      await this.parsed;
      const screen = this.screen();
      if (matches(screen, m)) return screen;
      if (this.exit) throw this.failure(`exited (${this.exit.code}) before showing ${describe(m)}`);
      if (Date.now() > deadline) throw this.failure(`never showed ${describe(m)}`);
      await sleep(20);
    }
  }

  async waitForGone(m: Match, timeout = WAIT_MS): Promise<string> {
    return this.waitFor((s) => !matches(s, m), timeout);
  }

  /** Waits until nothing new has been drawn for `quiet` ms. */
  async settle(quiet = 150, timeout = WAIT_MS): Promise<void> {
    const deadline = Date.now() + timeout;
    let seen = this.raw.length;
    let since = Date.now();
    while (Date.now() - since < quiet) {
      if (Date.now() > deadline) throw this.failure("never stopped drawing");
      await sleep(25);
      if (this.raw.length !== seen) {
        seen = this.raw.length;
        since = Date.now();
      }
    }
    await this.parsed;
  }

  /** Waits for the program to end on its own; fails if it does not in time. */
  async waitForExit(timeout = WAIT_MS): Promise<Exit> {
    const timer = sleep(timeout).then(() => undefined);
    const exit = await Promise.race([this.exited, timer]);
    if (!exit) throw this.failure("did not exit");
    return exit;
  }

  kill(): void {
    if (!this.exit) this.child.kill("SIGKILL");
  }

  private failure(what: string): Error {
    const frame = this.lines()
      .map((l) => `│${l}`)
      .join("\n");
    const tail = this.exit ? `\nIts last output:\n${this.raw.slice(-2000)}` : "";
    return new Error(
      `the terminal ${what}. It shows (${this.cols}x${this.rows}):\n${frame}${tail}`,
    );
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
