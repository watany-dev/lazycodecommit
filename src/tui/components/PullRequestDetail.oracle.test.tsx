import React from "react";
import stringWidth from "string-width";
import { describe, expect, it, vi } from "vitest";
import type { MergeStrategy } from "../../core/review.js";
import { press, render, settle } from "../../testing/keys.js";
import type { AsyncActionState } from "../hooks/useAsyncAction.js";
import { buildDisplayLines } from "../utils/displayLines.js";
import { ConflictDisplay } from "./ConflictDisplay.js";
import { PullRequestDetail } from "./PullRequestDetail.js";

// Oracles: the terminal (a frame never taller or wider than it), the terminal's
// safety (no control character from other people's text), and conservation (every
// comment CodeCommit returns is drawn somewhere).

function action<T extends unknown[]>(over: Partial<AsyncActionState<T>> = {}): AsyncActionState<T> {
  return { isProcessing: false, error: null, execute: vi.fn(), clearError: vi.fn(), ...over };
}

const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");

function renderDetail(extra: Record<string, unknown> = {}) {
  const screen = render(
    <PullRequestDetail
      pullRequest={
        {
          pullRequestId: "42",
          title: "fix: login timeout",
          authorArn: "arn:aws:iam::123456789012:user/watany",
          pullRequestStatus: "OPEN",
          creationDate: new Date("2026-02-13T10:00:00Z"),
          pullRequestTargets: [
            { destinationReference: "refs/heads/main", sourceReference: "refs/heads/topic" },
          ],
        } as never
      }
      differences={[{ afterBlob: { blobId: "x", path: "a.txt" } }]}
      commentThreads={[]}
      diffTexts={new Map([[":x", { before: "", after: text }]])}
      onBack={vi.fn()}
      onHelp={vi.fn()}
      onShowActivity={vi.fn()}
      comment={action()}
      reply={action()}
      approval={{ ...action(), approvals: [], evaluation: null }}
      merge={{
        ...action<[MergeStrategy]>(),
        onCheckConflicts: vi
          .fn()
          .mockResolvedValue({ mergeable: true, conflictCount: 0, conflictFiles: [] }),
      }}
      close={action()}
      commitView={{
        commits: [],
        differences: [],
        diffTexts: new Map(),
        isLoading: false,
        onLoad: vi.fn(),
        commitsAvailable: false,
      }}
      editComment={action()}
      deleteComment={action()}
      reaction={{ ...action(), byComment: new Map() }}
      {...(extra as object)}
    />,
  );
  Object.defineProperty(screen.stdout, "rows", { value: 24, configurable: true });
  Object.defineProperty(screen.stdout, "columns", { value: 80, configurable: true });
  return screen;
}

function expectFits(frame: string) {
  const lines = frame.split("\n");
  expect(lines.length, frame).toBeLessThanOrEqual(24);
  for (const l of lines) expect(stringWidth(l), l).toBeLessThanOrEqual(80);
}

describe("the review screen fits an 80x24 terminal with a box open", () => {
  // #149
  it("with a long comment being written", async () => {
    const screen = renderDetail();
    await press(screen, "j", "c");
    screen.stdin.write("word ".repeat(200));
    await settle();
    expectFits(screen.lastFrame()!);
  });

  // #149
  it("with a long inline comment being written", async () => {
    const screen = renderDetail();
    await press(screen, "j", "j", "C");
    screen.stdin.write("日本語の長いコメント".repeat(100));
    await settle();
    expectFits(screen.lastFrame()!);
  });

  // #150
  it.fails("on an overridden PR whose evaluation lists no rules", async () => {
    const screen = renderDetail({
      approval: {
        ...action(),
        approvals: [],
        evaluation: {
          overridden: true,
          approved: false,
          approvalRulesSatisfied: [],
          approvalRulesNotSatisfied: [],
        },
      },
    });
    await press(screen, "j", "G");
    expectFits(screen.lastFrame()!);
  });

  // #151
  it("with many conflicting files in the merge dialog", async () => {
    const conflictFiles = Array.from({ length: 40 }, (_, i) => `src/${"d".repeat(70)}/file${i}.ts`);
    const screen = renderDetail({
      merge: {
        ...action<[MergeStrategy]>(),
        onCheckConflicts: vi
          .fn()
          .mockResolvedValue({ mergeable: false, conflictCount: 40, conflictFiles }),
      },
    });
    await press(screen, "j", "m", "\r");
    await vi.waitFor(() => expect(screen.lastFrame()).toContain("Cannot merge"));
    expectFits(screen.lastFrame()!);
  });

  // #159
  it("with many drafts in the draft list", async () => {
    const list = Array.from({ length: 30 }, (_, i) => ({
      id: `d${i}`,
      token: "t",
      content: `draft ${i}`,
      target: { kind: "general" },
      createdAt: new Date().toISOString(),
      beforeCommitId: "b",
      afterCommitId: "a",
    }));
    const drafts = {
      list,
      saveError: null,
      setAside: null,
      hidden: 0,
      notice: null,
      add: vi.fn(),
      edit: vi.fn(),
      discard: vi.fn(),
      postAnyway: vi.fn(),
      submit: vi.fn(),
      state: { isProcessing: false, progress: null, error: null, clearError: vi.fn() },
    };
    const screen = renderDetail({ drafts });
    await press(screen, "j", "D");
    expectFits(screen.lastFrame()!);
    await press(screen, "e");
    await vi.waitFor(() => expect(screen.lastFrame()).toContain("Edit draft:"));
    expectFits(screen.lastFrame()!);
  });
});

// oxlint-disable-next-line no-control-regex -- finding them is the point
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;

describe("other people's text reaches the terminal escaped", () => {
  // #152: a file path can hold any byte but NUL and "/".
  it("in the merge dialog's conflicting files", () => {
    const { lastFrame } = render(
      <ConflictDisplay
        conflictSummary={{
          mergeable: false,
          conflictCount: 1,
          conflictFiles: ["x\u001b]52;c;aGk=\u0007.ts"],
        }}
        strategy="three-way"
        onDismiss={vi.fn()}
      />,
    );
    expect(lastFrame()!).not.toMatch(CONTROL);
  });
});

describe("every comment thread is drawn", () => {
  // #157: a comment on a whole file has no line.
  it("a comment on a file as a whole", () => {
    const lines = buildDisplayLines(
      [{ beforeBlob: { blobId: "b", path: "a.txt" }, afterBlob: { blobId: "c", path: "a.txt" } }],
      new Map([["b:c", { before: "x\n", after: "y\n" }]]),
      new Map(),
      new Map(),
      [
        {
          location: { filePath: "a.txt", filePosition: 0, relativeFileVersion: "AFTER" },
          comments: [
            { commentId: "1", authorArn: "arn:aws:iam::1:user/a", content: "whole-file note" },
          ],
        },
      ],
      new Map(),
      new Map(),
    );
    expect(lines.map((l) => l.text).join("\n")).toContain("whole-file note");
  });
});
