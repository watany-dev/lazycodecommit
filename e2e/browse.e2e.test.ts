import { describe, expect, it } from "vitest";
import { KEY } from "./harness/tty.js";
import { useWorld, type World } from "./harness/world.js";

// The browse screen (spec: ブラウズ): files on CodeCommit at a branch or commit, no clone needed.

const world = useWorld();

const LONG = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join("\n");

async function demo(w: World): Promise<void> {
  await w.repo("demo", {
    "README.md": "# demo\n",
    "docs/guide.md": "Guide on main\n",
    "docs/long.txt": `${LONG}\n`,
  });
  await w.commit("demo", "spike", { "docs/guide.md": "Guide on spike\n" }, "spike");
}

describe("browse", () => {
  it("walks into a folder, opens a file and comes back up", async () => {
    const w = world();
    await demo(w);
    const t = w.open(["browse", "--repo", "demo"]);
    await t.waitFor(/> docs\/\n\s+README\.md/);
    await t.press(KEY.enter);
    await t.waitFor("browse demo @ main : docs/");
    await t.moveTo("guide.md");
    await t.press(KEY.enter);
    await t.waitFor("1 │ Guide on main");
    await t.press("h");
    await t.waitFor(/> guide\.md/);
    await t.press("h");
    await t.waitFor(/> docs\/\n\s+README\.md/);
    await t.press("q");
    expect((await t.waitForExit()).code).toBe(0);
  });

  it("switches to another branch with b and shows its version of the file", async () => {
    const w = world();
    await demo(w);
    const t = w.open(["browse", "--repo", "demo", "--path", "docs"]);
    await t.waitFor("browse demo @ main : docs/");
    await t.press("b");
    await t.waitFor("ref:");
    await t.write("spi");
    await t.waitFor(/> spike/);
    await t.press(KEY.enter);
    await t.waitFor("browse demo @ spike");
    await t.moveTo("guide.md");
    await t.press(KEY.enter);
    await t.waitFor("1 │ Guide on spike");
    await t.press("q");
    await t.waitForExit();
  });

  it("scrolls a file longer than the screen to its end and back", async () => {
    const w = world();
    await demo(w);
    const t = w.open(["browse", "--repo", "demo", "--path", "docs"], { rows: 20 });
    await t.waitFor("browse demo @ main : docs/");
    await t.moveTo("long.txt");
    await t.press(KEY.enter);
    await t.waitFor("120 lines");
    expect(t.screen()).toContain("│ line 1\n");
    expect(t.screen()).not.toContain("line 120");
    await t.press("G");
    await t.waitFor("120 │ line 120");
    expect(t.screen()).not.toMatch(/ 1 │ line 1\n/);
    await t.press("g");
    await t.waitFor(/ 1 │ line 1\n/);
    await t.press("q");
    await t.waitForExit();
  });

  it("says when the path does not exist", async () => {
    const w = world();
    await demo(w);
    const t = w.open(["browse", "--repo", "demo", "--path", "nope"]);
    await t.waitFor("Error: demo has no file or folder nope at main.");
    await t.press("q");
    await t.waitForExit();
  });
});
