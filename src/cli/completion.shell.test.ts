import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { run } from "./main.js";

// Oracle: bash itself. The script is sourced and asked, as bash's completion
// would ask it, rather than read as text.

const dir = mkdtempSync(join(tmpdir(), "lazycc-completion-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function script(): Promise<string> {
  const out: string[] = [];
  await run(["completion", "bash"], {
    io: { out: (l: string) => out.push(l), err: () => {}, env: {}, cwd: dir, interactive: false },
  } as never);
  const path = join(dir, "lazycc.bash");
  writeFileSync(path, `${out.join("\n")}\n`);
  return path;
}

async function complete(...words: string[]): Promise<string[]> {
  const path = await script();
  const quoted = words.map((w) => `'${w}'`).join(" ");
  const out = execFileSync(
    "bash",
    [
      "-c",
      `source "$1"; COMP_WORDS=(${quoted}); COMP_CWORD=${words.length - 1}; _lazycc; printf '%s\\n' "\${COMPREPLY[@]}"`,
      "bash",
      path,
    ],
    { encoding: "utf8" },
  );
  return out.split("\n").filter(Boolean);
}

describe("the bash completion, run in bash", () => {
  it("offers the commands, the pr verbs and the flags of a command", async () => {
    expect(await complete("lazycc", "")).toContain("issue");
    expect(await complete("lazycc", "pr", "")).toContain("override");
    expect(await complete("lazycc", "pr", "list", "--st")).toEqual(["--state"]);
    expect(await complete("lazycc", "clone", "r", "--protocol", "")).toEqual([
      "https",
      "ssh",
      "grc",
    ]);
  });

  it("offers open and closed for pr list --state", async () => {
    expect(await complete("lazycc", "pr", "list", "--state", "")).toEqual(["open", "closed"]);
  });

  // #145
  it("offers all for issue list --state", async () => {
    expect(await complete("lazycc", "issue", "list", "--state", "")).toEqual([
      "open",
      "closed",
      "all",
    ]);
    expect(await complete("lazycc", "issue", "list", "-s", "a")).toEqual(["all"]);
    expect(await complete("lazycc", "pr", "list", "-s", "")).toEqual(["open", "closed"]);
  });
});

describe("the fish completion", () => {
  it("offers all for issue list --state only", async () => {
    const out: string[] = [];
    await run(["completion", "fish"], {
      io: { out: (l: string) => out.push(l), err: () => {}, env: {}, cwd: dir, interactive: false },
    } as never);
    const state = out
      .join("\n")
      .split("\n")
      .filter((l) => l.includes("-l state"));
    expect(state).toEqual([
      "complete -c lazycc -n '__fish_seen_subcommand_from pr; and __fish_seen_subcommand_from list' -l state -s s -x -a 'open closed'",
      "complete -c lazycc -n '__fish_seen_subcommand_from issue; and __fish_seen_subcommand_from list' -l state -s s -x -a 'open closed all'",
    ]);
  });
});
