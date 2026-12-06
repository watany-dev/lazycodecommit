import { describe, expect, it } from "vitest";
import { KEY } from "./harness/tty.js";
import { arnOf, COLLEAGUE, ME, useWorld, type World } from "./harness/world.js";

// The review screen (spec: レビュー画面), driven as a reviewer would: every
// scenario ends by asking CodeCommit what lazycc actually did.

const world = useWorld();

const BEFORE = "export const a = 1;\nexport const b = 2;\n";
const AFTER = "export const a = 1;\nexport const b = 3;\nexport const c = 4;\n";

/** demo with a colleague's PR #1 changing src/app.ts; returns its id. */
async function colleaguePr(w: World): Promise<string> {
  await w.repo("demo", { "README.md": "# demo\n", "src/app.ts": BEFORE });
  await w.commit("demo", "feature/x", { "src/app.ts": AFTER }, "change b");
  return w.pr("demo", "feature/x", "Change b", { author: COLLEAGUE });
}

describe("reviewing a colleague's PR", () => {
  it("posts an inline comment, a reply and a reaction, approves, and squash-merges", async () => {
    const w = world();
    const id = await colleaguePr(w);
    const t = w.open(["pr", "list", "--repo", "demo"]);
    await t.waitFor("> #1 Change b");
    await t.press(KEY.enter);
    await t.waitFor("+export const c = 4;");

    // The cursor starts on the file header; four rows down is the added line 2.
    await t.press("j", "j", "j", "j");
    expect(t.screen()).toMatch(/^ > +2 │ \+export const b = 3;$/m);
    await t.press("C");
    await t.waitFor("Inline comment on src/app.ts:2");
    await t.write("Why 3?");
    await t.waitFor("> Why 3?");
    await t.press(KEY.enter);
    await t.waitFor("💬 alice: Why 3?");
    // The comment shows once reloaded, but the box stays open, taking keys,
    // until the post has also marked it read, a later AWS call.
    await t.waitForGone("Inline comment on");

    await t.press("j", "R");
    await t.waitFor("Replying to alice: Why 3?");
    await t.write("Never mind, I see.");
    await t.waitFor("> Never mind, I see.");
    await t.press(KEY.enter);
    await t.waitFor("└ alice: Never mind, I see.");
    await t.waitForGone("Replying to alice");

    // The cursor is still on the comment: react with the picker's first reaction.
    await t.press("g");
    await t.waitFor("React to comment:");
    await t.press(KEY.enter);
    await t.waitForGone("React to comment:");

    await t.press("a");
    await t.waitFor("Approve this pull request?");
    await t.press("y");
    await t.waitFor("Approvals: alice ✓");

    await t.press("m");
    await t.waitFor("Select merge strategy:");
    await t.press("j", KEY.enter);
    await t.press("y");
    await t.waitFor("No open pull requests");
    await t.press("q");
    expect((await t.waitForExit()).code).toBe(0);

    const [comment, reply, ...more] = await w.comments(id);
    expect(more).toEqual([]);
    expect(comment).toMatchObject({
      content: "Why 3?",
      author: arnOf(ME),
      location: { filePath: "src/app.ts", filePosition: 2, relativeFileVersion: "AFTER" },
    });
    expect(reply).toMatchObject({ content: "Never mind, I see.", inReplyTo: comment?.id });
    expect(Object.values(await w.reactions(comment?.id ?? ""))).toEqual([[arnOf(ME)]]);
    expect(await w.approvers(id)).toEqual([arnOf(ME)]);
    const pr = await w.pull(id);
    expect(pr.pullRequestStatus).toBe("CLOSED");
    expect(pr.pullRequestTargets?.[0]?.mergeMetadata).toMatchObject({
      isMerged: true,
      mergedBy: arnOf(ME),
    });
  });

  it("closes a PR without merging after confirming, and leaves it open on cancel", async () => {
    const w = world();
    const id = await colleaguePr(w);
    const t = w.open(["pr", "view", id, "--repo", "demo"]);
    await t.waitFor("+export const c = 4;");
    await t.press("x");
    await t.waitFor("Close this pull request without merging?");
    await t.press("n");
    await t.waitForGone("Close this pull request without merging?");
    expect((await w.pull(id)).pullRequestStatus).toBe("OPEN");

    await t.press("x");
    await t.waitFor("Close this pull request without merging?");
    await t.press("y");
    // Done with the PR, the screen goes to the repository's open PRs.
    await t.waitFor("No open pull requests");
    await t.press("q");
    await t.waitForExit();
    const pr = await w.pull(id);
    expect(pr.pullRequestStatus).toBe("CLOSED");
    expect(pr.pullRequestTargets?.[0]?.mergeMetadata?.isMerged).toBe(false);
  });

  it("does not merge a source that moved while the screen was open, and says so", async () => {
    const w = world();
    const id = await colleaguePr(w);
    const t = w.open(["pr", "view", id, "--repo", "demo"]);
    await t.waitFor("+export const c = 4;");
    await w.commit("demo", "feature/x", { "src/app.ts": `${AFTER}export const d = 5;\n` }, "more");

    await t.press("m");
    await t.waitFor("Select merge strategy:");
    await t.press("j", KEY.enter);
    await t.waitFor("using squash?");
    await t.press("y");
    await t.waitFor("The source branch has moved since the pull request was read.");
    await t.press(KEY.esc);
    await t.waitFor("m merge");
    await t.press("q");
    await t.waitForExit();
    expect((await w.pull(id)).pullRequestStatus).toBe("OPEN");
  });
});

describe("typing into the comment box", () => {
  // Keys arrive in bursts over a slow link (CloudShell) and from an IME, and a
  // character can be split across two reads. CodeCommit must get exactly what was typed.
  const TEXT = "Typed in one go: 日本語の文、emoji 👍🏽 and é — plus ASCII 0123456789 ".repeat(3);

  it("posts every character of a burst, in order", async () => {
    const w = world();
    const id = await colleaguePr(w);
    const t = w.open(["pr", "view", id, "--repo", "demo"]);
    await t.waitFor("+export const c = 4;");
    await t.press("c");
    await t.waitFor("New Comment:");
    await t.write(TEXT);
    await t.settle();
    await t.press(KEY.enter);
    await t.waitFor("Comments (1):");
    await t.press("q");
    await t.waitForExit();
    expect((await w.comments(id)).map((c) => c.content)).toEqual([TEXT.trim()]);
  });

  it("puts a character split across two reads back together", async () => {
    const w = world();
    const id = await colleaguePr(w);
    const t = w.open(["pr", "view", id, "--repo", "demo"]);
    await t.waitFor("+export const c = 4;");
    await t.press("c");
    await t.waitFor("New Comment:");
    const bytes = Buffer.from("語👍");
    for (const cut of [1, 2, 3, 4, 5, 6]) await t.write(bytes.subarray(cut - 1, cut));
    await t.write(bytes.subarray(6));
    await t.waitFor("> 語👍");
    await t.press(KEY.left, KEY.backspace);
    await t.write("!");
    await t.waitFor("> !👍");
    await t.press(KEY.enter);
    await t.waitFor("alice: !👍");
    await t.press("q");
    await t.waitForExit();
    expect((await w.comments(id)).map((c) => c.content)).toEqual(["!👍"]);
  });

  it("posts on an Enter typed ahead in the same read as the text (#137)", async () => {
    // Keys queued over a slow link, or an IME commit and Enter, reach lazycc in one read.
    const w = world();
    const id = await colleaguePr(w);
    const t = w.open(["pr", "view", id, "--repo", "demo"]);
    await t.waitFor("+export const c = 4;");
    await t.press("c");
    await t.waitFor("New Comment:");
    await t.write("typed ahead\r");
    await t.waitFor("alice: typed ahead");
    await t.press("q");
    await t.waitForExit();
    expect((await w.comments(id)).map((c) => c.content)).toEqual(["typed ahead"]);
  });

  it("keeps a bracketed paste in the box, its line breaks as spaces", async () => {
    const w = world();
    const id = await colleaguePr(w);
    const t = w.open(["pr", "view", id, "--repo", "demo"]);
    await t.waitFor("+export const c = 4;");
    await t.press("c");
    await t.waitFor("New Comment:");
    await t.write("\u001b[200~line one\rline two\u001b[201~");
    await t.waitFor("> line one line two");
    await t.press(KEY.enter);
    await t.waitFor("alice: line one line two");
    await t.press("q");
    await t.waitForExit();
    expect((await w.comments(id)).map((c) => c.content)).toEqual(["line one line two"]);
  });

  it("types q into the box instead of quitting, and Ctrl+C still quits", async () => {
    const w = world();
    const id = await colleaguePr(w);
    const t = w.open(["pr", "view", id, "--repo", "demo"]);
    await t.waitFor("+export const c = 4;");
    await t.press("c");
    await t.waitFor("New Comment:");
    await t.write("quit?");
    await t.waitFor("> quit?");
    await t.press(KEY.ctrlC);
    expect((await t.waitForExit()).code).toBe(0);
    expect(await w.comments(id)).toEqual([]);
  });
});

describe("drafts", () => {
  it("keep across quitting lazycc, then post once each, in the order written", async () => {
    const w = world();
    const id = await colleaguePr(w);
    let t = w.open(["pr", "view", id, "--repo", "demo"]);
    await t.waitFor("+export const c = 4;");
    await t.press("j", "j", "j", "j", "C");
    await t.waitFor("Inline comment on src/app.ts:2");
    await t.write("first draft");
    await t.waitFor("> first draft");
    await t.press(KEY.tab);
    await t.press("c");
    await t.waitFor("New Comment:");
    await t.write("second draft");
    await t.waitFor("> second draft");
    await t.press(KEY.tab);
    await t.waitForGone("New Comment:");
    await t.press("q");
    await t.waitForExit();
    expect(await w.comments(id)).toEqual([]);

    t = w.open(["pr", "view", id, "--repo", "demo"]);
    await t.waitFor("+export const c = 4;");
    await t.press("D");
    await t.waitFor("second draft");
    expect(t.screen()).toContain("first draft");
    await t.press("S");
    await t.waitFor("Post 2 drafts, one comment at a time?");
    await t.press("y");
    await t.waitFor("💬 alice: first draft");
    await t.press("q");
    await t.waitForExit();

    const posted = await w.comments(id);
    expect(posted.map((c) => c.content)).toEqual(["first draft", "second draft"]);
    expect(posted[0]?.location).toMatchObject({ filePath: "src/app.ts", filePosition: 2 });

    // Nothing is left to post a second time.
    t = w.open(["pr", "view", id, "--repo", "demo"]);
    await t.waitFor("+export const c = 4;");
    await t.press("D");
    await t.waitFor("No drafts.");
    await t.press("q");
    await t.waitForExit();
    expect(await w.comments(id)).toHaveLength(2);
  });
});
