import { describe, expect, it } from "vitest";
import { KEY } from "./harness/tty.js";
import { COLLEAGUE, useWorld, type World } from "./harness/world.js";

// What the terminal itself goes through: resizes, text that tries to drive it,
// failures before the first screen, and leaving it as it was found.

const world = useWorld();

const LONG_TITLE = "A fairly long title that keeps going well past the width of a narrow terminal";

async function manyPrs(w: World, count: number): Promise<void> {
  await w.repo("demo", { "README.md": "# demo\n" });
  for (let i = 1; i <= count; i++) {
    await w.commit("demo", `f${i}`, { [`f${i}.txt`]: `${i}\n` }, `change ${i}`);
    await w.pr("demo", `f${i}`, `${i}: ${LONG_TITLE}`, { author: COLLEAGUE });
  }
}

/** The first row with anything on it. */
const header = (s: string) => s.split("\n").find((l) => l.trim() !== "") ?? "";

const sixtyLines = (f: (i: number) => string) =>
  Array.from({ length: 60 }, (_, i) => f(i)).join("\n");

/** The PR list of 25 PRs, cursor on #23, just shrunk from 120x30 to 60x16. */
async function shrunk(w: World) {
  await manyPrs(w, 25);
  const t = w.open(["pr", "list", "--repo", "demo"], { cols: 120, rows: 30 });
  await t.waitFor(`25: ${LONG_TITLE}`);
  await t.press("j", "j");
  await t.resize(60, 16);
  return t;
}

describe("resizing the terminal", () => {
  it("fits the PR list to a smaller terminal, header and cursor in view, and back", async () => {
    const w = world();
    const t = await shrunk(w);
    // A key draws the new size today (#140, below).
    await t.press("j", "k");
    await t.waitFor((s) => header(s).includes("lazycc — demo"));
    expect(t.wrappedRows()).toEqual([]);
    expect(t.screen()).toMatch(/^ > #23 23: A fairly long title.*…$/m);
    expect(t.lines().every((l) => l.length <= 60)).toBe(true);

    await t.resize(120, 30);
    await t.press("j", "k");
    await t.waitFor(`> #23 23: ${LONG_TITLE}`);
    expect(t.wrappedRows()).toEqual([]);
    await t.press("q");
    expect((await t.waitForExit()).code).toBe(0);
  });

  // Known bug #140: nothing is redrawn until the next key. This pins the bug down;
  // the fix makes it fail, and then it becomes "redraws without a key".
  it("is not redrawn for the new size until a key, a known bug (#140)", async () => {
    const w = world();
    const t = await shrunk(w);
    await t.settle(1000);
    expect(header(t.screen())).not.toContain("lazycc — demo");
    await t.press("j");
    await t.waitFor((s) => header(s).includes("lazycc — demo"));
    await t.press("q");
    await t.waitForExit();
  });

  it("keeps the review screen's header in view at 80x24, also at the end of a long diff", async () => {
    const w = world();
    await w.repo("demo", { "src/a.txt": sixtyLines((i) => `old ${i}`) });
    await w.commit(
      "demo",
      "f",
      { "src/a.txt": sixtyLines((i) => `new ${i} ${"x".repeat(90)}`) },
      "rewrite",
    );
    const id = await w.pr("demo", "f", LONG_TITLE, { author: COLLEAGUE });
    const t = w.open(["pr", "view", id, "--repo", "demo"], { cols: 80, rows: 24 });
    await t.waitFor("-old 9");
    expect(header(t.screen())).toMatch(/^ PR #1: A fairly long title.*…$/);
    expect(t.wrappedRows()).toEqual([]);
    await t.press("G");
    await t.waitFor("+new 59 xxx");
    expect(header(t.screen())).toMatch(/^ PR #1:/);
    expect(t.wrappedRows()).toEqual([]);
    await t.press("q");
    await t.waitForExit();
  });
});

describe("long text at 80x24", () => {
  it("keeps one row per branch when a branch name is long (#148)", async () => {
    const w = world();
    await w.repo("demo", { "README.md": "# demo\n" });
    const long = `topic/${"y".repeat(70)}`;
    await w.commit("demo", long, { "y.txt": "y\n" }, "long");
    await w.pr("demo", long, "Long branch", { author: COLLEAGUE });
    await w.commit("demo", "fix", { "f.txt": "f\n" }, "fix");
    const t = w.open(["branch"], { cwd: await w.clone("demo"), cols: 80, rows: 24 });
    await t.waitFor("topic/yyy");
    expect(t.wrappedRows()).toEqual([]);
    expect(t.screen()).toMatch(/^ > \* main/m);
    expect(t.screen()).toMatch(/^ {5}topic\/y+…\s*PR .*#1 Long branch/m);
    await t.press("q");
    await t.waitForExit();
  });

  it("keeps the review screen within the terminal while a long comment is written (#149)", async () => {
    const w = world();
    await w.repo("demo", { "a.txt": "a\n" });
    await w.commit("demo", "f", { "a.txt": "b\n" }, "change");
    const id = await w.pr("demo", "f", "Short", { author: COLLEAGUE });
    const t = w.open(["pr", "view", id, "--repo", "demo"], { cols: 80, rows: 24 });
    await t.waitFor("+b");
    await t.press("c");
    await t.waitFor("New Comment:");
    const text = `${"word ".repeat(199)}end`;
    await t.write(text);
    await t.waitFor(/word end/);
    expect(header(t.screen())).toMatch(/^ PR #1: Short/);
    expect(t.wrappedRows()).toEqual([]);
    await t.press(KEY.enter);
    await t.waitFor("Comments (1):");
    await t.press("q");
    await t.waitForExit();
    expect((await w.comments(id)).map((c) => c.content)).toEqual([text]);
  });
});

describe("text from CodeCommit that holds terminal escapes", () => {
  // A title, description, branch, file or comment is anyone's text. Drawn raw, an
  // escape could retitle the window, clear the screen or move the cursor (spec: 制御文字).
  const HOSTILE = "evil\x1b]0;pwned\x07\x1b[2J\x1b[Hgone\x1b[31mred\x9b0m\x07";

  it("draws none of them on the PR list, the review screen or home", async () => {
    const w = world();
    await w.repo("demo", { "README.md": "# demo\n" });
    await w.commit("demo", "f", { [`notes${HOSTILE}.txt`]: `body ${HOSTILE}\n` }, HOSTILE);
    const id = await w.pr("demo", "f", `Title ${HOSTILE}`, {
      author: COLLEAGUE,
      description: `Description ${HOSTILE}`,
    });
    await w.needsApproval(id);
    w.config({ repos: ["demo"] });

    for (const args of [
      ["pr", "list", "--repo", "demo"],
      ["pr", "view", id, "--repo", "demo"],
      [],
    ]) {
      const t = w.open(args);
      await t.waitFor("Title evil");
      await t.settle();
      // The screen was not cleared under the header, and the window kept its title.
      expect(t.lines()[0]?.trim() || t.lines()[1]?.trim()).toMatch(/^(lazycc|PR #1)/);
      expect(t.titles).toEqual([]);
      expect(t.raw).not.toContain("\x1b]0;pwned");
      expect(t.raw).not.toContain("\x1b[2J");
      // They are shown instead, in caret notation.
      expect(t.screen()).toContain("^[");
      await t.press("q");
      await t.waitForExit();
    }
  });
});

describe("failing before the first screen", () => {
  it("says the credentials are the problem, and q quits", async () => {
    const w = world();
    await manyPrs(w, 1);
    const t = w.open(["pr", "list", "--repo", "demo"], {
      env: { AWS_ACCESS_KEY_ID: "AKIDNOBODY" },
    });
    await t.waitFor("Error: AWS credentials are missing or expired.");
    await t.press("q");
    await t.waitForExit();
  });

  it("says the network is the problem when CodeCommit cannot be reached", async () => {
    const w = world();
    const t = w.open(["pr", "list", "--repo", "demo"], {
      env: { AWS_ENDPOINT_URL: "http://127.0.0.1:9" },
    });
    await t.waitFor("Error: Network error. Check your connection.");
    await t.press("q");
    await t.waitForExit();
  });
});

describe("leaving the terminal as it was", () => {
  it("shows the cursor again and ends synchronized output, on q and on Ctrl+C", async () => {
    const w = world();
    await manyPrs(w, 2);
    for (const quit of ["q", KEY.ctrlC]) {
      const t = w.open(["pr", "list", "--repo", "demo"]);
      await t.waitFor("2: A fairly long title");
      await t.press(quit);
      expect(await t.waitForExit()).toEqual({ code: 0, signal: null });
      // The last word on each mode is the one the terminal is left with.
      const last = (mode: string) => t.raw.lastIndexOf(`\x1b[?${mode}`);
      expect(last("25h")).toBeGreaterThan(last("25l"));
      expect(last("2026l")).toBeGreaterThan(last("2026h"));
    }
  });

  it("prints plain text without escapes when stdout is not a terminal", async () => {
    const w = world();
    await manyPrs(w, 2);
    const r = await w.run(["pr", "list", "--repo", "demo"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`2: ${LONG_TITLE}`);
    expect(r.stdout).not.toContain("\x1b");
  });
});
