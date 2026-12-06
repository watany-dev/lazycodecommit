import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KEY } from "./harness/tty.js";
import { COLLEAGUE, useWorld, type World } from "./harness/world.js";

// The home screen (spec: ホーム画面): what needs me across the watched repositories.

const world = useWorld();

/** api: a colleague's PR that needs my approval; web: my own PR. Both watched. */
async function twoRepos(w: World): Promise<{ theirs: string; mine: string }> {
  await w.repo("api", { "README.md": "# api\n" });
  await w.repo("web", { "README.md": "# web\n" });
  await w.commit("api", "feature/a", { "a.txt": "a\n" }, "add a");
  await w.commit("web", "feature/w", { "w.txt": "w\n" }, "add w");
  const theirs = await w.pr("api", "feature/a", "Colleague change", { author: COLLEAGUE });
  await w.needsApproval(theirs);
  const mine = await w.pr("web", "feature/w", "My change");
  w.config({ repos: ["api", "web"] });
  return { theirs, mine };
}

const row = (screen: string, text: string) =>
  screen.split("\n").find((l) => l.includes(text)) ?? "";

describe("home", () => {
  it("splits PRs into awaiting my approval and mine, and opens each in review", async () => {
    const w = world();
    await twoRepos(w);
    const t = w.open([]);
    const first = await t.waitFor("Colleague change");
    expect(first).toContain("Awaiting your approval (1)");
    expect(first).toContain("Your PRs (1)");
    expect(first).not.toContain("My change");
    // Unread until opened.
    expect(row(first, "Colleague change")).toMatch(/^ > ● api\s+#1/);

    await t.press(KEY.enter);
    await t.waitFor("PR #1: Colleague change");
    // The rules load after the PR.
    await t.waitFor("Rules: ✗ Not approved (0/1 rules satisfied)");
    await t.press(KEY.esc);
    await t.waitFor(
      (s) => row(s, "Colleague change") !== "" && !row(s, "Colleague change").includes("●"),
    );

    await t.press(KEY.tab);
    await t.waitFor("My change");
    await t.press(KEY.enter);
    await t.waitFor("PR #2: My change");
    await t.press("q");
    expect((await t.waitForExit()).code).toBe(0);
  });

  it("drops a PR from awaiting once I approve it", async () => {
    const w = world();
    await twoRepos(w);
    const t = w.open([]);
    await t.waitFor("Colleague change");
    await t.press(KEY.enter);
    await t.waitFor("PR #1: Colleague change");
    await t.press("a");
    await t.waitFor("Approve this pull request?");
    await t.press("y");
    await t.waitFor("Approvals: alice ✓");
    await t.press(KEY.esc);
    await t.waitFor("Awaiting your approval (0)");
    await t.press("q");
    await t.waitForExit();
  });

  it("shows PRs opened and closed elsewhere after R", async () => {
    const w = world();
    const { mine } = await twoRepos(w);
    const t = w.open([]);
    await t.waitFor("Colleague change");

    await w.commit("api", "feature/b", { "b.txt": "b\n" }, "add b");
    const second = await w.pr("api", "feature/b", "Second colleague change", { author: COLLEAGUE });
    await w.needsApproval(second);
    await w.closePr(mine);
    await t.press("R");
    const after = await t.waitFor("Second colleague change");
    expect(after).toContain("Awaiting your approval (2)");
    expect(after).toContain("Your PRs (0)");
    await t.press("q");
    await t.waitForExit();
  });

  it("keeps the cursor on its PR across R, and moves to the next when that PR leaves (#136)", async () => {
    const w = world();
    await twoRepos(w);
    await w.commit("api", "feature/b", { "b.txt": "b\n" }, "add b");
    const second = await w.pr("api", "feature/b", "Second change", { author: COLLEAGUE });
    await w.needsApproval(second);
    const t = w.open([]);
    await t.waitFor("Second change");
    await t.waitFor("Colleague change");
    await t.moveTo("Colleague change");

    // A newer PR lands above the cursor; the cursor stays on the PR it was on.
    await w.commit("api", "feature/c", { "c.txt": "c\n" }, "add c");
    await w.needsApproval(await w.pr("api", "feature/c", "Newest change", { author: COLLEAGUE }));
    await t.press("R");
    await t.waitFor("Awaiting your approval (3)");
    expect(row(t.screen(), "Colleague change")).toMatch(/^ > /);

    // The PR under the cursor is closed elsewhere: the cursor takes the row at its place.
    await w.closePr("1");
    await t.press("R");
    await t.waitFor("Awaiting your approval (2)");
    expect(t.screen()).toMatch(/^ > .*(Second change|Newest change)/m);
    await t.press("q");
    await t.waitForExit();
  });

  it("filters with /, and Esc clears the filter", async () => {
    const w = world();
    await twoRepos(w);
    await w.commit("api", "feature/c", { "c.txt": "c\n" }, "add c");
    await w.needsApproval(await w.pr("api", "feature/c", "Another one", { author: COLLEAGUE }));
    const t = w.open([]);
    await t.waitFor("Another one");
    await t.waitFor("Colleague change");
    await t.press("/");
    await t.write("anoth");
    await t.waitForGone("Colleague change");
    expect(t.screen()).toContain("Another one");
    await t.press(KEY.esc);
    await t.waitFor("Colleague change");
    await t.press("q");
    await t.waitForExit();
  });

  it("adds and removes watched repositories from the picker, saving the config", async () => {
    const w = world();
    await twoRepos(w);
    await w.repo("tools", { "README.md": "# tools\n" });
    const configFile = join(w.dir, "config", "lazycc", "config.json");
    const t = w.open([]);
    await t.waitFor("Colleague change");
    await t.press("r");
    await t.waitFor("repositories (2 watched)");
    // Watched ones first (api, web), then tools: watch tools, then unwatch api.
    await t.press("j", "j", "w");
    await t.waitFor("repositories (3 watched)");
    await t.press("<", "w");
    await t.waitFor("repositories (2 watched)");
    expect(JSON.parse(readFileSync(configFile, "utf8")).repos.toSorted()).toEqual(["tools", "web"]);
    await t.press(KEY.esc);
    await t.waitFor("Your PRs (1)");
    await t.waitFor("Awaiting your approval (0)");
    await t.press("q");
    await t.waitForExit();
  });
});
