import { PassThrough } from "node:stream";
import * as fc from "fast-check";
import { render } from "ink";
import type { ReactElement } from "react";
import stringWidth from "string-width";
import { describe, expect, it, vi } from "vitest";
import { type BranchActions, type BranchRow, deleteRefusal } from "../core/branch.js";
import type { BrowseActions } from "../core/browse.js";
import type { ReviewService } from "../core/review.js";
import { press, render as renderScreen, settle } from "../testing/keys.js";
import { KeysProvider } from "./hooks/useKeys.js";
import { keyStream } from "./keyStream.js";

vi.mock("ink", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ink")>()),
  useApp: () => ({ exit: vi.fn() }),
}));

const { BranchesApp } = await import("./BranchesApp.js");
const { BrowseApp } = await import("./BrowseApp.js");
const { RepoPicker } = await import("./components/RepoPicker.js");
const { PullRequestList } = await import("./components/PullRequestList.js");

// Oracle: the terminal. A frame wider or taller than the terminal is one Ink
// can no longer redraw in place (spec: TUI の画面は端末の行数に収める), for any
// size and any text, on the screens screenSize.prop.test.tsx does not cover.

function mount(node: ReactElement, columns: number, rows: number) {
  const source = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: vi.fn(),
    ref: vi.fn(),
    unref: vi.fn(),
  });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns, rows });
  let frame = "";
  stdout.on("data", (d) => {
    frame = String(d);
  });
  const app = render(<KeysProvider>{node}</KeysProvider>, {
    stdin: keyStream(source as unknown as NodeJS.ReadStream, { write: vi.fn() }),
    stdout: stdout as unknown as NodeJS.WriteStream,
    debug: true,
  });
  return { source, app, frame: () => frame };
}

function expectFits(frame: string, columns: number, rows: number) {
  const lines = frame.replace(/\n$/, "").split("\n");
  expect(lines.length, frame).toBeLessThanOrEqual(rows);
  for (const l of lines) expect(stringWidth(l), l).toBeLessThanOrEqual(columns);
}

const branchRow = (name: string, i: number): BranchRow => ({
  name,
  isDefault: i === 0,
  tip: "t",
  state: "none",
  lastCommit: { date: new Date(), author: "alice" },
});

function branches(
  names: string[],
  prOf: (name: string) => BranchRow["pr"] = () => undefined,
): BranchActions {
  const rows = names.map((n, i) => {
    const pr = prOf(n);
    return { ...branchRow(n, i), ...(pr ? { pr, state: "open" as const } : {}) };
  });
  return {
    repository: "demo",
    load: async () => ({ repository: "demo", defaultBranch: names[0]!, rows }),
    deleteBranch: async () => {},
    refusal: (row) => deleteRefusal(row, {}),
    switchBranch: async () => {},
    consoleUrl: (b) => `https://console/${b}`,
  };
}

describe("screens fit the terminal", () => {
  it("browse shows a file of long, wide and tabbed lines within the terminal", async () => {
    const lineOf = fc.constantFrom(
      "short",
      "x".repeat(300),
      "日本語の行".repeat(30),
      "🎉".repeat(80),
      "\t\ttab\tend",
      "",
    );
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          columns: fc.integer({ min: 40, max: 120 }),
          rows: fc.integer({ min: 10, max: 40 }),
        }),
        fc.array(lineOf, { minLength: 1, maxLength: 60 }),
        async (s, ls) => {
          const text = `marker\n${ls.join("\n")}`;
          const actions = {
            repository: "demo",
            startRef: "main",
            open: async (ref: string, path: string) =>
              path === "f.txt"
                ? { kind: "file", ref, path, size: text.length, text }
                : {
                    kind: "folder",
                    ref,
                    path: "",
                    entries: [{ name: "f.txt", path: "f.txt", type: "file" }],
                  },
            branches: async () => ["main"],
            consoleUrl: () => "u",
          } as unknown as BrowseActions;
          const t = mount(<BrowseApp actions={actions} path="f.txt" />, s.columns, s.rows);
          try {
            await vi.waitFor(() => expect(t.frame()).toContain("marker"));
            expectFits(t.frame(), s.columns, s.rows);
          } finally {
            t.app.unmount();
          }
        },
      ),
      { numRuns: 30 },
    );
  }, 60_000);

  // #148
  it("the branch table keeps one line per branch at 80 columns", async () => {
    const t = mount(
      <BranchesApp
        actions={branches(["main", `topic/${"y".repeat(70)}`, "fix", "wip"])}
        service={{} as ReviewService}
        start={null}
        onCreate={vi.fn()}
      />,
      80,
      15,
    );
    try {
      await vi.waitFor(() => expect(t.frame()).toContain("wip"));
      expectFits(t.frame(), 80, 15);
      expect(t.frame()).toMatch(/^ *> +\* main/m);
    } finally {
      t.app.unmount();
    }
  });

  // #148
  it.each([42, 62, 80])("a long name leaves room for the PR at %i columns", async (columns) => {
    const long = `topic/${"y".repeat(70)}`;
    const t = mount(
      <BranchesApp
        actions={branches(["main", long], (n) =>
          n === long ? { id: "7", title: "Fix the login" } : undefined,
        )}
        service={{} as ReviewService}
        start={null}
        onCreate={vi.fn()}
      />,
      columns,
      15,
    );
    try {
      await vi.waitFor(() => expect(t.frame()).toContain("topic/"));
      expectFits(t.frame(), columns, 15);
      expect(t.frame()).toMatch(/topic\/y+… +PR .*#7 Fix the login/);
    } finally {
      t.app.unmount();
    }
  });

  // #148
  it("the branch table keeps one line per branch at any width from 40", async () => {
    const nameOf = fc.constantFrom(
      "fix",
      "feature/login",
      `topic/${"y".repeat(70)}`,
      "日本語".repeat(10),
      "1234",
    );
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          columns: fc.integer({ min: 40, max: 120 }),
          rows: fc.integer({ min: 10, max: 30 }),
        }),
        fc.array(nameOf, { minLength: 1, maxLength: 20 }),
        async (s, names) => {
          const unique = ["main", ...names.map((n, i) => `${n}${i}`)];
          const t = mount(
            <BranchesApp
              actions={branches(unique)}
              service={{} as ReviewService}
              start={null}
              onCreate={vi.fn()}
            />,
            s.columns,
            s.rows,
          );
          try {
            await vi.waitFor(() => expect(t.frame()).toContain("main"));
            expectFits(t.frame(), s.columns, s.rows);
            expect(t.frame()).toMatch(/^ *> +\* main/m);
          } finally {
            t.app.unmount();
          }
        },
      ),
      { numRuns: 30 },
    );
  }, 60_000);

  // #147
  it.fails("the repository picker keeps one line per repository", async () => {
    const long = `platform-${"x".repeat(60)}`;
    const names = ["demo0", `${long}1`, "demo2", `${long}3`, `${long}4`, "demo5", "demo6"];
    const t = mount(
      <RepoPicker
        actions={{
          listRepositories: async () => names,
          watched: () => [],
          toggleWatch: async () => [],
        }}
        current={undefined}
        onSelect={vi.fn()}
        onOpenList={vi.fn()}
        onBack={vi.fn()}
      />,
      40,
      15,
    );
    try {
      await vi.waitFor(() => expect(t.frame()).toContain("demo0"));
      expectFits(t.frame(), 40, 15);
    } finally {
      t.app.unmount();
    }
  });

  // #146
  it.fails("the PR list fits a 13-row terminal", async () => {
    const t = mount(
      <PullRequestList
        repositoryName="demo"
        pullRequests={["a", "b", "c"].map((title, i) => ({
          pullRequestId: String(i + 1),
          title,
          authorArn: "arn:aws:iam::1:user/u",
          creationDate: new Date(),
          status: "OPEN" as const,
        }))}
        onSelect={vi.fn()}
        onBack={vi.fn()}
        onHelp={vi.fn()}
        statusFilter="OPEN"
        onChangeStatusFilter={vi.fn()}
        searchQuery=""
        onChangeSearchQuery={vi.fn()}
        pagination={{ currentPage: 1, hasNextPage: false, hasPreviousPage: false }}
        onNextPage={vi.fn()}
        onPreviousPage={vi.fn()}
      />,
      80,
      13,
    );
    try {
      await vi.waitFor(() => expect(t.frame()).toContain("#3"));
      expectFits(t.frame(), 80, 13);
    } finally {
      t.app.unmount();
    }
  });
});

describe("the browse ref picker", () => {
  // #158: the oracle is the branch list. A typed name that is a branch opens that branch.
  it.fails("opens the branch whose name was typed", async () => {
    const opened: string[] = [];
    const actions = {
      repository: "demo",
      startRef: "main",
      open: async (ref: string) => {
        opened.push(ref);
        return { kind: "folder", ref, path: "", entries: [] };
      },
      branches: async () => ["bugfix", "fix", "main"],
      consoleUrl: () => "u",
    } as unknown as BrowseActions;
    const screen = renderScreen(<BrowseApp actions={actions} path="" />);
    await vi.waitFor(() => expect(screen.lastFrame()).toContain("main"));
    await press(screen, "b");
    await settle();
    await press(screen, "f", "i", "x", "\r");
    await vi.waitFor(() => expect(opened.length).toBe(2));
    expect(opened.at(-1)).toBe("fix");
  });
});
