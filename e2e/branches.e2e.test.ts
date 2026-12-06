import { describe, expect, it } from "vitest";
import { KEY } from "./harness/tty.js";
import { useWorld, type World } from "./harness/world.js";

// The branch screen (spec: ブランチ×PR 対応表) inside a clone, whose origin is
// the stand-in CodeCommit: deletes go to CodeCommit, switches to the clone.

const world = useWorld();

/**
 * demo with main (default), spike (no PR), feature/done (merged by PR #2) and
 * feature/open (open PR #1); the clone is on main. Rows are newest first, and
 * all were made within a second, so scenarios move to a row by its name.
 */
async function branches(w: World): Promise<string> {
  await w.repo("demo", { "README.md": "# demo\n" });
  await w.commit("demo", "feature/open", { "o.txt": "o\n" }, "open");
  await w.pr("demo", "feature/open", "Open one");
  await w.commit("demo", "feature/done", { "d.txt": "d\n" }, "done");
  await w.merge(await w.pr("demo", "feature/done", "Done one"));
  await w.commit("demo", "spike", { "s.txt": "s\n" }, "spike");
  return w.clone("demo");
}

describe("branch screen", () => {
  it("lists each branch with its PR state", async () => {
    const w = world();
    const t = w.open(["branch"], { cwd: await branches(w) });
    const screen = await t.waitFor("#1 Open one");
    const row = (name: string) => screen.split("\n").find((l) => l.includes(` ${name} `)) ?? "";
    expect(row("main")).toMatch(/^ > \* main\s+-/);
    expect(row("spike")).toMatch(/spike\s+-\s+↑1 ↓0/);
    expect(row("feature/done")).toMatch(/merged .*#2 Done one/);
    expect(row("feature/open")).toMatch(/PR .*#1 Open one/);
    await t.press("q");
    expect((await t.waitForExit()).code).toBe(0);
  });

  it("deletes a branch on CodeCommit only after confirming", async () => {
    const w = world();
    const t = w.open(["branch"], { cwd: await branches(w) });
    await t.waitFor("#1 Open one");
    await t.moveTo("spike");
    await t.press("d");
    await t.waitFor("Delete origin/spike on CodeCommit?");
    await t.press("n");
    await t.waitForGone("Delete origin/spike on CodeCommit?");
    expect(await w.tip("demo", "spike")).toBeDefined();

    await t.press("d");
    await t.waitFor("Delete origin/spike on CodeCommit?");
    await t.press("y");
    await t.waitForGone(/ spike /);
    expect(await w.tip("demo", "spike")).toBeUndefined();
    // The merged branch goes the same way.
    await t.moveTo("feature/done");
    await t.press("d");
    await t.waitFor("Delete origin/feature/done on CodeCommit?");
    await t.press(KEY.enter);
    await t.waitForGone(/ feature\/done /);
    expect(await w.tip("demo", "feature/done")).toBeUndefined();
    await t.press("q");
    await t.waitForExit();
  });

  it("refuses to delete the default branch or one with an open PR", async () => {
    const w = world();
    const t = w.open(["branch"], { cwd: await branches(w) });
    await t.waitFor("#1 Open one");
    await t.press("d");
    await t.waitFor(/main is the default branch/);
    await t.moveTo("feature/open");
    await t.press("d");
    await t.waitFor("feature/open has an open pull request (#1).");
    await t.press("q");
    await t.waitForExit();
    expect(await w.tip("demo", "main")).toBeDefined();
    expect(await w.tip("demo", "feature/open")).toBeDefined();
  });

  it("switches the clone to a branch with Space", async () => {
    const w = world();
    const clone = await branches(w);
    const t = w.open(["branch"], { cwd: clone });
    await t.waitFor("#1 Open one");
    await t.moveTo("spike");
    await t.press(" ");
    await t.waitFor("Switched to spike.");
    expect(w.git(clone, "branch", "--show-current")).toBe("spike");
    await t.press("q");
    await t.waitForExit();
  });

  it("opens a branch's PR in review and comes back to the table", async () => {
    const w = world();
    const t = w.open(["branch"], { cwd: await branches(w) });
    await t.waitFor("#1 Open one");
    await t.moveTo("feature/open");
    await t.press(KEY.enter);
    await t.waitFor("PR #1: Open one");
    await t.press(KEY.esc);
    await t.waitFor("branches of demo");
    await t.press("q");
    await t.waitForExit();
  });

  it("creates a PR for a branch with o and opens it", async () => {
    const w = world();
    const t = w.open(["branch"], { cwd: await branches(w) });
    await t.waitFor("#1 Open one");
    await t.moveTo("spike");
    await t.press("o");
    // pr create runs in the plain terminal (EDITOR=true keeps the filled-in title), then the TUI opens the PR.
    await t.waitFor("PR #3: spike");
    await t.press("q");
    await t.waitForExit();
    const pr = await w.pull("3");
    expect(pr.pullRequestTargets?.[0]).toMatchObject({
      sourceReference: "refs/heads/spike",
      destinationReference: "refs/heads/main",
    });
  });
});
