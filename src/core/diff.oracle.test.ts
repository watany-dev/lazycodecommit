import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CodeCommitApi, PullRequest } from "../aws/codecommit.js";
import { pullRequestDiff } from "./diff.js";

// Oracle: git itself. Whatever pr diff prints for a file must turn the before
// file into the after file under `git apply`.

const PR = { repository: "r", destinationCommit: "d", sourceCommit: "s" } as PullRequest;

async function diffOf(before: Uint8Array, after: Uint8Array): Promise<Uint8Array> {
  const blobs: Record<string, Uint8Array> = { b1: before, b2: after };
  const api = {
    differences: async () => [
      { path: "f.txt", before: { id: "b1", mode: "100644" }, after: { id: "b2", mode: "100644" } },
    ],
    blob: async (_repository: string, id: string) => blobs[id]!,
  } as unknown as CodeCommitApi;
  return pullRequestDiff(PR, { api });
}

/** The file git apply makes of `before` with `patch`, or null when it refuses the patch. */
function applied(before: Uint8Array, patch: Uint8Array): Buffer | null {
  const dir = mkdtempSync(join(tmpdir(), "lazycc-diff-oracle-"));
  try {
    writeFileSync(join(dir, "f.txt"), before);
    writeFileSync(join(dir, "p.diff"), patch);
    try {
      execFileSync("git", ["apply", "p.diff"], { cwd: dir, stdio: "pipe" });
    } catch {
      return null;
    }
    return readFileSync(join(dir, "f.txt"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const enc = new TextEncoder();
const line = fc.constantFrom(
  "a",
  "b",
  "c",
  "",
  " ",
  "\r",
  "a\r",
  "\\",
  "+x",
  "-y",
  "@@",
  "é",
  "日本",
);
const file = fc
  .tuple(fc.array(line, { maxLength: 12 }), fc.boolean())
  .map(([ls, nl]) => ls.join("\n") + (nl && ls.length > 0 ? "\n" : ""));

describe("pr diff, checked by git apply", () => {
  it("turns any UTF-8 file into any other", async () => {
    await fc.assert(
      fc.asyncProperty(file, file, async (b, a) => {
        fc.pre(b !== a);
        const [before, after] = [enc.encode(b), enc.encode(a)];
        expect(applied(before, await diffOf(before, after))).toEqual(Buffer.from(after));
      }),
      { numRuns: 60 },
    );
  }, 60_000);

  it("turns any file of bytes without NUL into any other", async () => {
    // Few distinct bytes, so lines repeat and hunks have context.
    const bytes = fc
      .uint8Array({ maxLength: 40 })
      .map((b) =>
        Uint8Array.from(b, (x) => [0x0a, 0x0d, 0x61, 0x81, 0xe9, 0xef, 0xbb, 0xbf, 0xff][x % 9]!),
      );
    await fc.assert(
      fc.asyncProperty(bytes, bytes, async (before, after) => {
        fc.pre(!Buffer.from(before).equals(Buffer.from(after)));
        expect(applied(before, await diffOf(before, after))).toEqual(Buffer.from(after));
      }),
      { numRuns: 60 },
    );
  }, 60_000);

  // #142: the decoder dropped the BOM.
  it("keeps a change that only adds a BOM", async () => {
    const [before, after] = [enc.encode("a\n"), enc.encode("﻿a\n")];
    expect(applied(before, await diffOf(before, after))).toEqual(Buffer.from(after));
  });

  // #143: bytes that are not UTF-8 came out as U+FFFD.
  it("keeps bytes that are not UTF-8", async () => {
    const before = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x61, 0x0a]);
    const after = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x62, 0x0a]);
    expect(applied(before, await diffOf(before, after))).toEqual(Buffer.from(after));
  });
});
