import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BranchActions,
  type BranchRow,
  type BranchTable,
  deleteRefusal,
} from "../core/branch.js";
import type { ReviewService } from "../core/review.js";
import { press, render } from "../testing/keys.js";

const exit = vi.fn();
vi.mock("ink", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ink")>()),
  useApp: () => ({ exit }),
}));

const { BranchesApp } = await import("./BranchesApp.js");

const ROWS: BranchRow[] = [
  { name: "main", isDefault: true, tip: "m", state: "none" },
  {
    name: "feature/login",
    isDefault: false,
    tip: "f",
    state: "open",
    pr: { id: "42", title: "Fix login" },
    rules: { approved: false, overridden: false, satisfied: [], notSatisfied: ["one"] },
    ahead: 2,
    behind: 1,
    lastCommit: { date: new Date(), author: "alice" },
  },
  { name: "done", isDefault: false, tip: "d", state: "merged", pr: { id: "7", title: "Old" } },
  { name: "wip", isDefault: false, tip: "w", state: "none" },
  { name: "release", isDefault: false, tip: "r", state: "none", target: { id: "42", title: "x" } },
];

function actions(over: Partial<BranchActions> = {}): BranchActions {
  const table: BranchTable = { repository: "demo", defaultBranch: "main", rows: ROWS };
  return {
    repository: "demo",
    load: vi.fn(async () => table),
    deleteBranch: vi.fn(async () => {}),
    refusal: (row) => deleteRefusal(row, {}),
    switchBranch: vi.fn(async () => {}),
    consoleUrl: (b) => `https://console/${b}`,
    ...over,
  };
}

const service = {
  getPullRequestDetail: vi.fn(async () => ({
    pullRequest: { pullRequestId: "42", title: "Fix login", pullRequestTargets: [] },
    differences: [],
    commentThreads: [],
  })),
  getReactionsForComments: vi.fn(async () => new Map()),
} as unknown as ReviewService;

async function setup(a = actions(), start: Parameters<typeof BranchesApp>[0]["start"] = null) {
  const onCreate = vi.fn();
  const r = render(<BranchesApp actions={a} service={service} start={start} onCreate={onCreate} />);
  await vi.waitFor(() => expect(r.lastFrame()).toContain("wip"));
  return { ...r, onCreate, a };
}

beforeEach(() => {
  exit.mockReset();
});

describe("BranchesApp", () => {
  it("leaves for another view or the picker on 1, 3, r and Ctrl+r", async () => {
    for (const [k, want] of [
      ["1", { view: "home" }],
      ["3", { view: "browse" }],
      ["r", { pick: true }],
      ["\u0012", { pick: true }],
    ] as const) {
      exit.mockReset();
      const onSwitch = vi.fn();
      const r = render(
        <BranchesApp
          actions={actions()}
          service={service}
          start={null}
          onCreate={vi.fn()}
          onSwitch={onSwitch}
        />,
      );
      await vi.waitFor(() => expect(r.lastFrame()).toContain("r repositories"));
      await press(r.stdin, "2", k);
      expect(onSwitch.mock.calls).toEqual([[want]]);
      expect(exit).toHaveBeenCalledOnce();
      r.unmount();
    }
  });

  it("lists branches with state, counts, PR and rules", async () => {
    const { lastFrame } = await setup();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("branches of demo");
    expect(frame).toMatch(/> \* main/);
    expect(frame).toContain("↑2 ↓1");
    expect(frame).toContain("#42 Fix login");
    expect(frame).toContain("✗ 0/1");
    expect(frame).toContain("merged");
  });

  it("opens the review for a branch with an open PR, and comes back on Esc", async () => {
    const { lastFrame, stdin, a } = await setup();
    await press(stdin, "j", "\r");
    await vi.waitFor(() => expect(lastFrame()).toContain("PR #42"));
    await press(stdin, "\u001B");
    await vi.waitFor(() => expect(lastFrame()).toContain("branches of demo"));
    expect(a.load).toHaveBeenCalledTimes(2);
    expect(exit).not.toHaveBeenCalled();
  });

  it("starts on a review when asked", async () => {
    const r = render(
      <BranchesApp
        actions={actions()}
        service={service}
        start={{ reviewPullRequestId: "42" }}
        onCreate={vi.fn()}
      />,
    );
    await vi.waitFor(() => expect(r.lastFrame()).toContain("PR #42"));
  });

  it("shows a note it starts with", async () => {
    const { lastFrame } = await setup(actions(), { message: "Aborted: the title is empty." });
    expect(lastFrame()).toContain("Aborted: the title is empty.");
  });

  it("explains Enter and o on rows where they do not apply", async () => {
    const { lastFrame, stdin, onCreate } = await setup();
    await press(stdin, "\r");
    expect(lastFrame()).toContain("main has no open pull request. Press o to create one.");
    await press(stdin, "o");
    expect(lastFrame()).toContain("main is the default branch.");
    await press(stdin, "j", "n");
    expect(lastFrame()).toContain("feature/login already has #42. Press Enter.");
    expect(onCreate).not.toHaveBeenCalled();
  });

  it("leaves the TUI to create a PR with o, lazygit's key, or n", async () => {
    for (const k of ["o", "n"]) {
      exit.mockReset();
      const { stdin, onCreate, unmount } = await setup();
      await press(stdin, "j", "j", "j", k);
      expect(onCreate).toHaveBeenCalledWith("wip");
      expect(exit).toHaveBeenCalled();
      unmount();
    }
  });

  it("deletes after confirming, and refuses protected branches", async () => {
    const { lastFrame, stdin, a } = await setup();
    await press(stdin, "d");
    expect(lastFrame()).toContain("main is the default branch.");
    await press(stdin, "j", "d");
    expect(lastFrame()).toContain("feature/login has an open pull request (#");
    await press(stdin, "j", "d");
    expect(lastFrame()).toContain("Delete origin/done on CodeCommit? (Enter/y, Esc/n)");
    await press(stdin, "n");
    expect(a.deleteBranch).not.toHaveBeenCalled();
    await press(stdin, "d", "\r");
    await vi.waitFor(() => expect(lastFrame()).toContain("Deleted origin/done."));
    expect(a.deleteBranch).toHaveBeenCalledWith(ROWS[2]);
  });

  it("refuses the destination of an open PR, and shows it in the table", async () => {
    const { lastFrame, stdin, a } = await setup();
    expect(lastFrame()).toContain("target of #42");
    await press(stdin, ">", "d");
    expect(lastFrame()).toContain("release is the destination of an open pull request (#42).");
    expect(a.deleteBranch).not.toHaveBeenCalled();
  });

  it("refuses what the actions refuse, such as the issues branch, without asking", async () => {
    const { lastFrame, stdin, a } = await setup(
      actions({
        refusal: (row) => (row.name === "wip" ? "wip holds this repository's issues" : undefined),
      }),
    );
    await press(stdin, "j", "j", "j", "d");
    expect(lastFrame()).toContain("wip holds this repository's issues");
    expect(lastFrame()).not.toContain("Delete origin/wip");
    expect(a.deleteBranch).not.toHaveBeenCalled();
  });

  it("deletes on y too", async () => {
    const { lastFrame, stdin, a } = await setup();
    await press(stdin, "j", "j", "d", "y");
    await vi.waitFor(() => expect(lastFrame()).toContain("Deleted origin/done."));
    expect(a.deleteBranch).toHaveBeenCalledWith(ROWS[2]);
  });

  it("shows why an action failed", async () => {
    const userError = Object.assign(new Error("fatal: local changes"), { name: "GitError" });
    const awsError = Object.assign(new Error("no"), { name: "AccessDeniedException" });
    const a = actions({
      switchBranch: vi.fn(async () => Promise.reject(userError)),
      deleteBranch: vi.fn(async () => Promise.reject(awsError)),
    });
    const { lastFrame, stdin } = await setup(a);
    await press(stdin, " ");
    await vi.waitFor(() => expect(lastFrame()).toContain("fatal: local changes"));
    await press(stdin, "j", "j", "d", "y");
    await vi.waitFor(() => expect(lastFrame()).toContain("Access denied"));
  });

  it("switches with Space, only inside a clone", async () => {
    const { lastFrame, stdin, a } = await setup();
    await press(stdin, "j", "j", "j", " ");
    await vi.waitFor(() => expect(lastFrame()).toContain("Switched to wip."));
    expect(a.switchBranch).toHaveBeenCalledWith(ROWS[3]);

    const { switchBranch: _, ...outside } = actions();
    const o = await setup(outside);
    expect(o.lastFrame()).not.toContain("Space switch");
    await press(o.stdin, " ");
    expect(o.lastFrame()).toContain("Switching needs a clone of the repository.");
  });

  it("filters by name and clears the filter with Esc", async () => {
    const { lastFrame, stdin } = await setup();
    await press(stdin, "/", "w", "i", "\r");
    expect(lastFrame()).toContain("filter: wi");
    expect(lastFrame()).not.toContain("feature/login");
    await press(stdin, "/", "z", "z", "\r");
    expect(lastFrame()).toContain("No branch matches.");
    await press(stdin, "/", "\u001B");
    await vi.waitFor(() => expect(lastFrame()).toContain("feature/login"));
  });

  it("filters ignoring case, like the other list screens", async () => {
    const { lastFrame, stdin } = await setup();
    await press(stdin, "/", "L", "O", "G", "\r");
    expect(lastFrame()).toContain("feature/login");
    expect(lastFrame()).not.toContain("No branch matches.");
  });

  it("refreshes with a fetch on R, shows the URL on u, and moves with k", async () => {
    const { lastFrame, stdin, a } = await setup();
    await press(stdin, "j", "k", "u");
    expect(lastFrame()).toContain("https://console/main");
    await press(stdin, "R");
    await vi.waitFor(() => expect(a.load).toHaveBeenLastCalledWith({ fetch: true }));
  });

  it("ignores row actions while the table reloads", async () => {
    let calls = 0;
    const table: BranchTable = { repository: "demo", defaultBranch: "main", rows: ROWS };
    const a = actions({
      load: vi.fn(async () => (calls++ === 0 ? table : new Promise<BranchTable>(() => {}))),
    });
    const { lastFrame, stdin } = await setup(a);
    await press(stdin, "R", "j", "j", "d");
    expect(lastFrame()).not.toContain("Delete origin/done");
    await press(stdin, "R");
    expect(a.load).toHaveBeenCalledTimes(2);
    await press(stdin, "q");
    expect(exit).toHaveBeenCalled();
  });

  it("shows help, runs a key from it, and quits on q", async () => {
    const { lastFrame, stdin } = await setup();
    await press(stdin, "?");
    expect(lastFrame()).toContain("Branches help");
    await press(stdin, "\u001B");
    await vi.waitFor(() => expect(lastFrame()).toContain("branches of demo"));
    await press(stdin, "j", "?", "/", "U", "R", "L", "\r", "\r");
    await vi.waitFor(() => expect(lastFrame()).toContain("https://console/feature/login"));
    await press(stdin, "q");
    expect(exit).toHaveBeenCalled();
  });

  it("goes to the first and last branch with < > and Home End, and stays on Esc", async () => {
    const { lastFrame, stdin } = await setup();
    await press(stdin, ">");
    expect(lastFrame()).toMatch(/> {3}release/);
    await press(stdin, "<");
    expect(lastFrame()).toMatch(/> \* main/);
    await press(stdin, "\x1b[F");
    expect(lastFrame()).toMatch(/> {3}release/);
    await press(stdin, "\x1b[H", "\u001B");
    expect(lastFrame()).toMatch(/> \* main/);
    expect(exit).not.toHaveBeenCalled();
  });

  it("shows load errors and an empty repository", async () => {
    const failing = actions({ load: vi.fn(async () => Promise.reject(new Error("boom"))) });
    const r = render(
      <BranchesApp actions={failing} service={service} start={null} onCreate={vi.fn()} />,
    );
    await vi.waitFor(() => expect(r.lastFrame()).toContain("Error: boom"));

    const empty = actions({ load: vi.fn(async () => ({ repository: "demo", rows: [] })) });
    const e = render(
      <BranchesApp actions={empty} service={service} start={null} onCreate={vi.fn()} />,
    );
    await vi.waitFor(() => expect(e.lastFrame()).toContain("No branches."));
    await press(e.stdin, "\r", "j");
    expect(e.lastFrame()).toContain("No branches.");
  });
});

describe("BranchesApp with hostile text", () => {
  // Commit author names and PR titles hold any byte; branch names can hold C1 controls.
  // oxlint-disable-next-line no-control-regex -- finding them is the point
  const RAW = /\x1b\]52|\x1b\[2J|\u009b/;

  it("shows names, authors, titles and messages with control characters made visible", async () => {
    const row: BranchRow = {
      name: "x\u009b2J",
      isDefault: false,
      tip: "h",
      state: "open",
      pr: { id: "9", title: "t\x1b[2J" },
      lastCommit: { date: new Date(), author: "a\x1b]52;c;aGk=\x07" },
    };
    const gitError = Object.assign(new Error("fatal: \x1b]52;c;aGk=\x07"), { name: "GitError" });
    const a = actions({
      load: vi.fn(async () => ({ repository: "demo", rows: [...ROWS, row] })),
      switchBranch: vi.fn(async (r: BranchRow) => {
        if (r === row) throw gitError;
      }),
    });
    const { lastFrame, stdin } = await setup(a);
    const frame = lastFrame() ?? "";
    expect(frame).not.toMatch(RAW);
    expect(frame).toContain("x^[[2J");
    expect(frame).toContain("#9 t^[[2J");
    expect(frame).toContain("a^[]52;c");
    await press(stdin, "/", "x", "\r", " ");
    await vi.waitFor(() => expect(lastFrame()).toContain("fatal: ^[]52;c;aGk=^G"));
    expect(lastFrame()).not.toMatch(RAW);
  });
});

describe("BranchesApp, from mutation testing", () => {
  const cursorOn = (frame: string | undefined) =>
    frame
      ?.split("\n")
      .filter((l) => /^ ?> /.test(l))
      .map((l) => l.replace(/^ ?> +(\* )?/, "").split(/\s+/)[0]);

  it("moves one row at a time and stays inside the table", async () => {
    const { stdin, lastFrame } = await setup();
    expect(cursorOn(lastFrame())).toEqual(["main"]);
    await press(stdin, "k");
    expect(cursorOn(lastFrame())).toEqual(["main"]);
    await press(stdin, "j", "\u001B[B");
    expect(cursorOn(lastFrame())).toEqual(["done"]);
    await press(stdin, "j", "j", "j");
    expect(cursorOn(lastFrame())).toEqual(["release"]);
    await press(stdin, "\u001B[A");
    expect(cursorOn(lastFrame())).toEqual(["wip"]);
  });

  it("starts a filter from the first match", async () => {
    const { stdin, lastFrame } = await setup();
    await press(stdin, "j", "j", "/", "n", "\r");
    await vi.waitFor(() => expect(lastFrame()).toContain("filter: n"));
    expect(cursorOn(lastFrame())).toEqual(["main"]);
  });

  it("shows the URL only on u, and clears a note on the next key", async () => {
    const { stdin, lastFrame } = await setup();
    await press(stdin, "x");
    expect(lastFrame()).not.toContain("https://console");
    await press(stdin, "u");
    expect(lastFrame()).toContain("https://console/main");
    await press(stdin, "x");
    expect(lastFrame()).not.toContain("https://console");
  });

  it("reviews only an open PR, not a merged one", async () => {
    const { stdin, lastFrame } = await setup();
    await press(stdin, "j", "j", "\r");
    expect(lastFrame()).toContain("done has no open pull request. Press o to create one.");
  });

  it("refuses to delete the default branch, and reports a switch", async () => {
    const { stdin, lastFrame } = await setup();
    await press(stdin, "d");
    expect(lastFrame()).toContain("main is the default branch.");
    await press(stdin, "j", "j", "j", " ");
    await vi.waitFor(() => expect(lastFrame()).toContain("Switched to wip."));
  });

  it("marks only the selected row, and leaves the counts blank when unknown", async () => {
    const { lastFrame } = await setup();
    const lines = (lastFrame() ?? "").split("\n");
    expect(lines.filter((l) => /^ ?> /.test(l))).toHaveLength(1);
    const wip = lines.find((l) => l.includes("wip")) ?? "";
    expect(wip).not.toContain("↑");
    expect(lines.find((l) => l.includes("feature/login"))).toContain("↑2 ↓1");
  });

  it("says Working while it reloads over a table, and offers Space only in a clone", async () => {
    let finish: (t: BranchTable) => void = () => {};
    let calls = 0;
    const table: BranchTable = { repository: "demo", defaultBranch: "main", rows: ROWS };
    const a = actions({
      load: vi.fn(() => {
        calls++;
        return calls === 1 ? Promise.resolve(table) : new Promise<BranchTable>((r) => (finish = r));
      }),
    });
    const { stdin, lastFrame } = await setup(a);
    expect(lastFrame()).toContain("d delete Space switch / filter");
    await press(stdin, "R");
    expect(lastFrame()).toContain("Working...");
    expect(lastFrame()).toContain("wip");
    finish(table);
    await vi.waitFor(() => expect(lastFrame()).not.toContain("Working..."));
    const { switchBranch: _, ...noClone } = actions();
    const outside = await setup(noClone);
    expect(outside.lastFrame()).toContain("d delete / filter");
  });

  it("clears a load error when a refresh works", async () => {
    let fail = true;
    const table: BranchTable = { repository: "demo", defaultBranch: "main", rows: ROWS };
    const a = actions({
      load: vi.fn(async () => {
        if (fail) throw new Error("denied");
        return table;
      }),
    });
    const r = render(<BranchesApp actions={a} service={service} start={null} onCreate={vi.fn()} />);
    await vi.waitFor(() => expect(r.lastFrame()).toContain("Error: denied"));
    fail = false;
    await press(r.stdin, "R");
    await vi.waitFor(() => expect(r.lastFrame()).toContain("wip"));
    expect(r.lastFrame()).not.toContain("Error");
  });
});
