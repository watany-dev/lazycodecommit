import { describe, expect, it } from "vitest";
import { version } from "../../package.json" with { type: "json" };
import type { CiApi, CiRun } from "../aws/ci.js";
import type { CodeCommitApi, PullRequest } from "../aws/codecommit.js";
import type { CommentThread, ReviewApi } from "../aws/review.js";
import { newDraft } from "../core/commentDrafts.js";
import type { Git } from "../git/git.js";
import { GitError } from "../git/git.js";
import { type Config, ConfigError } from "../state/config.js";
import {
  type FakeApi,
  type FakeReviewApi,
  type FakeState,
  fakeApi,
  fakeGit,
  fakeReviewApi,
  fakeState,
  pullRequest,
} from "../testing/fakes.js";
import type { ReviewRequest, TopRequest } from "../tui/index.js";
import { type Deps, run, USAGE } from "./main.js";

interface Setup {
  interactive?: boolean;
  onTop?: (request: TopRequest) => Promise<void>;
  git?: Partial<Git>;
  api?: CodeCommitApi;
  review?: ReviewApi;
  ci?: CiApi;
  /** The answer to every question. */
  confirm?: boolean;
  config?: Config | Error;
  env?: Record<string, string>;
  state?: FakeState;
  edit?: (text: string) => Promise<string>;
  files?: Record<string, string>;
  stdin?: string;
  /** stdout is a terminal; defaults to `interactive`. */
  outIsTerminal?: boolean;
}

async function cli(args: string[], setup: Setup = {}) {
  const out: string[] = [];
  const written: Uint8Array[] = [];
  const err: string[] = [];
  const confirms: string[] = [];
  const apiOptions: object[] = [];
  const ciOptions: object[] = [];
  const reviewOptions: object[] = [];
  const reviews: ReviewRequest[] = [];
  const tops: TopRequest[] = [];
  const deps: Deps = {
    io: {
      out: (l) => out.push(l),
      write: (bytes) => written.push(bytes),
      err: (l) => err.push(l),
      env: setup.env ?? {},
      cwd: "/work",
      interactive: setup.interactive ?? false,
      outIsTerminal: setup.outIsTerminal ?? setup.interactive ?? false,
      confirm: async (question) => {
        confirms.push(question);
        return setup.confirm ?? true;
      },
      edit: setup.edit ?? (async (t) => t),
      readFile: async (path) => setup.files?.[path] ?? null,
      readStdin: async () => setup.stdin ?? "",
    },
    createGit: () => fakeGit(setup.git),
    createApi: async (o) => {
      apiOptions.push(o);
      return setup.api ?? fakeApi();
    },
    createReviewApi: async (o) => {
      reviewOptions.push(o);
      return setup.review ?? fakeReviewApi();
    },
    createCiApi: async (o) => {
      ciOptions.push(o);
      return setup.ci ?? { recentBuilds: async () => [], recentExecutions: async () => [] };
    },
    loadConfig: async () => {
      if (setup.config instanceof Error) throw setup.config;
      return setup.config ?? {};
    },
    createState: () => setup.state ?? fakeState(),
    openReview: async (request) => void reviews.push(request),
    openTop: async (request) => {
      tops.push(request);
      await setup.onTop?.(request);
    },
  };
  const code = await run(args, deps);
  return {
    code,
    out: out.join("\n"),
    written: Buffer.concat(written),
    err: err.join("\n"),
    confirms,
    apiOptions,
    ciOptions,
    reviewOptions,
    reviews,
    tops,
  };
}

const json = (s: string) => JSON.parse(s);

describe("top level", () => {
  it.each([["--version"], ["-v"]])("prints the version for %s", async (flag) => {
    expect(await cli([flag])).toMatchObject({ code: 0, out: version });
  });

  it.each([[["--help"]], [["-h"]], [["help"]], [["pr", "--help"]], [["pr", "-h"]]])(
    "prints usage for %j",
    async (args) => {
      expect(await cli(args)).toMatchObject({ code: 0, out: USAGE });
    },
  );

  it.each([
    [["pr", "list", "--help"], "lazycc pr list [--state open|closed] [-L limit]"],
    [["pr", "create", "-h"], "lazycc pr create [-B base]"],
    [["branch", "--help"], "lazycc branch"],
    [["clone", "--help"], "lazycc clone <repo>"],
    [["completion", "--help"], "lazycc completion bash|zsh|fish"],
  ])("prints only the command's usage for %j", async (args, line) => {
    const r = await cli(args);
    expect(r.code).toBe(0);
    expect(r.out).toContain(line);
    expect(r.out).toContain("--profile <name>");
    expect(r.out).not.toContain("lazycc pr view");
  });

  it("lays a command's usage out as Usage, its lines, then the common flags", async () => {
    const lines = (await cli(["pr", "list", "--help"])).out.split("\n");
    expect(lines.slice(0, 4)).toEqual([
      "Usage:",
      "  lazycc pr list [--state open|closed] [-L limit]   the newest N created, most recently active first",
      "",
      "Flags for every command:",
    ]);
  });

  it("exits 2 for bare `pr`", async () => {
    expect(await cli(["pr"])).toMatchObject({ code: 2, out: USAGE });
  });

  it.each([
    [["nope"], "Unknown command: nope"],
    [["pr", "nope"], "Unknown command: pr nope"],
    [["pr", "list", "--bogus"], "Unknown option '--bogus'"],
    [["pr", "view", "1", "2"], "Unexpected argument: 2"],
    [["pr", "list", "--state", "merged"], "--state must be open or closed"],
    [["pr", "list", "-L", "0"], "--limit must be a positive integer: 0"],
    [["pr", "list", "-L", "0x10"], "--limit must be a positive integer: 0x10"],
    [["pr", "list", "-L", "1e1"], "--limit must be a positive integer: 1e1"],
    [["pr", "list", "-L", " 2"], "--limit must be a positive integer:  2"],
    [["pr", "list", "-L", "2.0"], "--limit must be a positive integer: 2.0"],
    [["pr", "view", "1", "-R", ""], "--repo needs a repository name"],
    [["browse", ""], "--repo needs a repository name"],
    [["clone", ""], "clone needs a repository name"],
    [["status", "--repo="], "--repo needs a repository name"],
  ])("exits 2 for %j", async (args, message) => {
    const r = await cli(args);
    expect(r.code).toBe(2);
    expect(r.err).toContain(message);
  });
});

describe("context and errors", () => {
  it("passes region and profile from the remote and flags to the SDK", async () => {
    const r = await cli(["pr", "list", "--profile", "p"]);
    expect(r.apiOptions).toEqual([{ region: "ap-northeast-1", profile: "p", concurrency: 8 }]);
    expect((await cli(["pr", "list", "-R", "x", "--region", "us-west-2"])).apiOptions).toEqual([
      { region: "us-west-2", concurrency: 8 },
    ]);
    const capped = await cli(["pr", "list"], { config: { concurrency: 3 } });
    expect(capped.apiOptions).toEqual([{ region: "ap-northeast-1", concurrency: 3 }]);
  });

  it("uses the SDK's region for URLs when none was given", async () => {
    const api = fakeApi([pullRequest({ id: "4" })]);
    const r = await cli(["pr", "view", "4", "-R", "demo"], {
      api,
      git: { topLevel: async () => null },
    });
    expect(r.out).toContain("https://us-west-2.console.aws.amazon.com/");
  });

  it("exits 1 on a config error", async () => {
    const r = await cli(["pr", "list"], { config: new ConfigError("/c.json", "bad") });
    expect(r).toMatchObject({ code: 1, err: "lazycc: /c.json: bad" });
  });

  it("explains expired credentials with the profile", async () => {
    const api = fakeApi([], {
      listPullRequestIds: async () => {
        throw Object.assign(new Error("token expired"), { name: "ExpiredTokenException" });
      },
    });
    const r = await cli(["pr", "list"], { api, env: { AWS_PROFILE: "dev" } });
    expect(r.code).toBe(1);
    expect(r.err).toContain("aws sso login --profile dev");
  });

  it("shows other errors by name, with a stack under LAZYCC_DEBUG", async () => {
    const api = fakeApi([], {
      listPullRequestIds: async () => {
        throw Object.assign(new Error("no such repo"), { name: "InvalidRepositoryNameException" });
      },
    });
    expect(await cli(["pr", "list"], { api })).toMatchObject({
      code: 1,
      err: "lazycc: InvalidRepositoryNameException: no such repo",
    });
    const debug = await cli(["pr", "list"], { api, env: { LAZYCC_DEBUG: "1" } });
    expect(debug.err).toContain("at ");
  });

  it("shows plain errors and non-errors", async () => {
    const plain = fakeApi([], {
      listPullRequestIds: async () => {
        throw new Error("boom");
      },
    });
    expect((await cli(["pr", "list"], { api: plain })).err).toBe("lazycc: boom");
    const weird = fakeApi([], {
      listPullRequestIds: async () => {
        throw "weird";
      },
    });
    expect((await cli(["pr", "list"], { api: weird })).err).toBe("lazycc: weird");
  });

  it("shows git errors as they are", async () => {
    const git = {
      commits: async () => {
        throw new GitError(["log"], "fatal: bad revision", 128);
      },
    };
    expect(await cli(["pr", "create", "--fill"], { git })).toMatchObject({
      code: 1,
      err: "lazycc: fatal: bad revision",
    });
  });
});

describe("pr create", () => {
  it("prints the new PR", async () => {
    const r = await cli(["pr", "create", "--fill"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe(
      "Created pull request #42: Add thing\nhttps://ap-northeast-1.console.aws.amazon.com/codesuite/codecommit/repositories/demo/pull-requests/42/details?region=ap-northeast-1",
    );
  });

  it("prints JSON", async () => {
    const r = await cli([
      "pr",
      "create",
      "--fill",
      "--json",
      "-B",
      "main",
      "-H",
      "topic",
      "-t",
      "T",
      "-b",
      "B",
    ]);
    expect(json(r.out)).toMatchObject({
      id: "42",
      title: "T",
      description: "B",
      status: "OPEN",
      url: expect.any(String),
    });
  });

  it("prints the same JSON shape as pr view, as the spec says, new or existing", async () => {
    const keys = (s: string) => Object.keys(json(s)).toSorted();
    const view = await cli(["pr", "view", "5", "--json"], {
      api: fakeApi([pullRequest({ id: "5" })]),
    });
    const created = await cli(["pr", "create", "--fill", "--json"]);
    expect(keys(created.out)).toEqual(keys(view.out));
    expect(json(created.out).checks).toBeNull();
    const existing = await cli(["pr", "create", "--fill", "--json"], {
      api: fakeApi([pullRequest({ id: "5" })]),
    });
    expect(keys(existing.out)).toEqual([...keys(view.out), "existing"].toSorted());
    expect(existing.err.split("\n")).toHaveLength(1);
  });

  it("creates from the base and head flags", async () => {
    const api = fakeApi();
    const r = await cli(["pr", "create", "--fill", "-B", "dev", "-H", "feature"], { api });
    expect(r.code).toBe(0);
    expect(api.created[0]).toMatchObject({ destinationBranch: "dev", sourceBranch: "feature" });
  });

  it("pushes with --push without asking", async () => {
    const pushed: string[] = [];
    const r = await cli(["pr", "create", "--fill", "--push"], {
      interactive: true,
      git: { unpushedCount: async () => 1, push: async (b) => void pushed.push(b) },
    });
    expect(r.code).toBe(0);
    expect(pushed).toEqual(["topic"]);
    expect(r.confirms).toEqual([]);
  });

  it("opens the editor on a terminal unless --fill is given", async () => {
    const edits: string[] = [];
    const edit = async (t: string) => {
      edits.push(t);
      return t;
    };
    await cli(["pr", "create"], { interactive: true, edit });
    expect(edits).toHaveLength(1);
    await cli(["pr", "create", "--fill"], { interactive: true, edit });
    expect(edits).toHaveLength(1);
  });

  it("exits 1 and points at an existing PR", async () => {
    const api = fakeApi([pullRequest({ id: "5", title: "Old" })]);
    const r = await cli(["pr", "create", "--fill"], { api });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("already open: #5 Old");
    expect(r.err).toContain("/pull-requests/5/details");
    const j = await cli(["pr", "create", "--fill", "--json"], { api });
    expect(j.code).toBe(1);
    expect(json(j.out)).toMatchObject({ existing: true, id: "5" });
  });

  it("prints a dry run", async () => {
    const git = { unpushedCount: async () => null };
    const r = await cli(["pr", "create", "--fill", "--dry-run"], { git });
    expect(r.out).toBe(
      "Would push and create a pull request in demo:\n  topic → main\n  title: Add thing\n  body:\n    Because.",
    );
    const blank = await cli(["pr", "create", "--fill", "--dry-run", "-b", "a\n\nb"]);
    expect(blank.out).toContain("    a\n\n    b");
    const empty = await cli(["pr", "create", "--fill", "--dry-run", "-b", ""]);
    expect(empty.out).toContain("body: (empty)");
    expect(empty.out).toMatch(/^Would create/);
    const j = await cli(["pr", "create", "--fill", "--dry-run", "--json"]);
    expect(json(j.out)).toEqual({
      dryRun: true,
      repository: "demo",
      head: "topic",
      base: "main",
      title: "Add thing",
      body: "Because.",
      wouldPush: false,
    });
  });

  it("passes every flag through", async () => {
    const api = fakeApi();
    const git = { unpushedCount: async () => 1 };
    expect((await cli(["pr", "create", "--fill", "--no-push"], { git, api })).err).toContain(
      "--no-push was given",
    );
    expect(
      (await cli(["pr", "create", "--fill", "--push", "-F", "x.md"], { git, api })).err,
    ).toContain("x.md does not exist");
  });
});

describe("arguments after --", () => {
  it("are positionals for commands other than clone", async () => {
    const r = await cli(["pr", "view", "--", "6"], { api: fakeApi([pullRequest({ id: "6" })]) });
    expect(r.code).toBe(0);
    expect(r.out).toContain("#6");
  });
});

describe("pr list", () => {
  const prs = [
    pullRequest({ id: "1", title: "Short", lastActivityDate: new Date("2026-11-03T00:00:00Z") }),
    pullRequest({
      id: "12",
      title: "A longer title",
      sourceBranch: "feature/x",
      authorArn: "arn:aws:sts::1:assumed-role/Dev/bob",
      isMerged: true,
      status: "CLOSED",
    }),
  ];

  it("prints aligned rows", async () => {
    const r = await cli(["pr", "list", "--state", "closed"], { api: fakeApi(prs) });
    expect(r.out).toBe("#12  A longer title  feature/x → main  Dev/bob  2026-11-02T00:00:00Z");
    const open = await cli(["pr", "list", "-L", "5"], { api: fakeApi(prs) });
    expect(open.out).toBe("#1  Short  topic → main  alice  2026-11-03T00:00:00Z");
  });

  it("says when there are none", async () => {
    expect(await cli(["pr", "list"])).toMatchObject({
      code: 0,
      out: "",
      err: "No open pull requests in demo.",
    });
  });

  it("prints JSON, with MERGED for merged PRs", async () => {
    const r = await cli(["pr", "list", "--state", "CLOSED", "--json"], { api: fakeApi(prs) });
    expect(json(r.out)).toEqual([
      {
        id: "12",
        title: "A longer title",
        description: "",
        status: "MERGED",
        author: "arn:aws:sts::1:assumed-role/Dev/bob",
        repository: "demo",
        sourceBranch: "feature/x",
        destinationBranch: "main",
        sourceCommit: "s1",
        destinationCommit: "d1",
        createdAt: "2026-11-01T00:00:00Z",
        updatedAt: "2026-11-02T00:00:00Z",
        url: "https://ap-northeast-1.console.aws.amazon.com/codesuite/codecommit/repositories/demo/pull-requests/12/details?region=ap-northeast-1",
      },
    ]);
    expect(json((await cli(["pr", "list", "--json"])).out)).toEqual([]);
  });
});

describe("pr view", () => {
  it("prints the current branch's PR", async () => {
    const api = fakeApi([pullRequest({ id: "3", description: "Details here." })]);
    const r = await cli(["pr", "view"], { api });
    expect(r.out.split("\n")).toEqual([
      "A pull request #3",
      "OPEN · alice wants to merge topic into main",
      "created 2026-11-01T00:00:00Z · updated 2026-11-02T00:00:00Z",
      "",
      "Details here.",
      "",
      "https://ap-northeast-1.console.aws.amazon.com/codesuite/codecommit/repositories/demo/pull-requests/3/details?region=ap-northeast-1",
    ]);
  });

  it("prints a PR by id as JSON, and marks a missing description", async () => {
    const api = fakeApi([pullRequest({ id: "8", isMerged: true })]);
    expect(json((await cli(["pr", "view", "8", "--json"], { api })).out)).toMatchObject({
      id: "8",
      status: "MERGED",
    });
    expect((await cli(["pr", "view", "8"], { api })).out).toContain("(no description)");
    expect((await cli(["pr", "view", "8"], { api })).out).toContain("MERGED ·");
  });

  it("exits 1 when there is no PR", async () => {
    expect((await cli(["pr", "view"])).code).toBe(1);
  });

  it("shows an unparseable ARN as is", async () => {
    const api = fakeApi([pullRequest({ id: "3", authorArn: "someone" })]);
    expect((await cli(["pr", "view"], { api })).out).toContain("OPEN · someone wants");
    const root = fakeApi([pullRequest({ id: "3", authorArn: "arn:aws:iam::1:root" })]);
    expect((await cli(["pr", "view"], { api: root })).out).toContain("OPEN · root wants");
  });
});

describe("pr diff", () => {
  const changed = {
    differences: async () => [{ path: "a.txt", before: { id: "b1", mode: "100644" } }],
    blob: async () => new TextEncoder().encode("gone\x1b[31m\n"),
  };

  it("prints git's diff of the current branch's PR inside the clone", async () => {
    const api = fakeApi([pullRequest({ id: "3", mergeBase: "mb", sourceCommit: "s3" })]);
    const asked: string[] = [];
    const r = await cli(["pr", "diff"], {
      api,
      git: {
        diff: async (before, after) => {
          asked.push(`${before}..${after}`);
          return Buffer.from("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n");
        },
      },
    });
    expect(r.code).toBe(0);
    expect(asked).toEqual(["mb..s3"]);
    expect(r.written.toString()).toBe(
      "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
    );
  });

  // #144: a patch for a CRLF file applies only with its CRs.
  it("writes the diff exactly when stdout is not a terminal", async () => {
    const blobs: Record<string, string> = { b1: "a\r\nb\r\n", b2: "a\r\nc\r\n" };
    const api = fakeApi([pullRequest({ id: "3" })], {
      differences: async () => [
        {
          path: "f.txt",
          before: { id: "b1", mode: "100644" },
          after: { id: "b2", mode: "100644" },
        },
      ],
      blob: async (_r: string, id: string) => new TextEncoder().encode(blobs[id]),
    });
    const r = await cli(["pr", "diff", "3", "-R", "demo"], {
      api,
      git: { topLevel: async () => null },
    });
    expect(r).toMatchObject({ code: 0, out: "" });
    expect(r.written.toString()).toBe(
      "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,2 +1,2 @@\n a\r\n-b\r\n+c\r\n",
    );
  });

  // #143: a file that is not UTF-8 came out as U+FFFD.
  it("writes the bytes of a file that is not UTF-8 as they are, and U+FFFD for them in JSON", async () => {
    const api = fakeApi([pullRequest({ id: "3" })], {
      differences: async () => [{ path: "f.txt", after: { id: "b1", mode: "100644" } }],
      blob: async () => Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
    });
    const setup = { api, git: { topLevel: async () => null } };
    const r = await cli(["pr", "diff", "3", "-R", "demo"], setup);
    expect(r.written.subarray(-6)).toEqual(Buffer.from([0x2b, 0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const value = json((await cli(["pr", "diff", "3", "-R", "demo", "--json"], setup)).out);
    expect((value as { diff: string }).diff).toContain("+caf\ufffd\n");
  });

  it("shows each CR as ^M on a terminal, so a change of line endings is visible", async () => {
    const blobs: Record<string, string> = { b1: "a\n", b2: "a\r\n" };
    const api = fakeApi([pullRequest({ id: "3" })], {
      differences: async () => [
        {
          path: "f.txt",
          before: { id: "b1", mode: "100644" },
          after: { id: "b2", mode: "100644" },
        },
      ],
      blob: async (_r: string, id: string) => new TextEncoder().encode(blobs[id]),
    });
    const r = await cli(["pr", "diff", "3", "-R", "demo"], {
      api,
      outIsTerminal: true,
      git: { topLevel: async () => null },
    });
    expect(r.out.split("\n").slice(-2)).toEqual(["-a", "+a^M"]);
    expect(r.written.length).toBe(0);
  });

  it("builds the diff from the API outside a clone, with control characters made visible on a terminal", async () => {
    const api = fakeApi([pullRequest({ id: "3" })], changed);
    const r = await cli(["pr", "diff", "3", "-R", "demo"], {
      api,
      outIsTerminal: true,
      git: { topLevel: async () => null },
    });
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toEqual([
      "diff --git a/a.txt b/a.txt",
      "deleted file mode 100644",
      "--- a/a.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-gone^[[31m",
    ]);
  });

  it("prints nothing for a PR without changes", async () => {
    const api = fakeApi([pullRequest({ id: "3" })], { differences: async () => [] });
    const r = await cli(["pr", "diff", "3", "-R", "demo"], {
      api,
      git: { topLevel: async () => null },
    });
    expect(r).toMatchObject({ code: 0, out: "" });
    expect(r.written.length).toBe(0);
  });

  it("prints the PR and the diff, exact, as JSON", async () => {
    const api = fakeApi([pullRequest({ id: "3" })], changed);
    const r = await cli(["pr", "diff", "3", "-R", "demo", "--json"], {
      api,
      git: { topLevel: async () => null },
    });
    const value = json(r.out) as { pullRequest: { id: string }; diff: string };
    expect(value.pullRequest.id).toBe("3");
    expect(value.diff).toContain("-gone\x1b[31m\n");
  });

  it("prints on a terminal too instead of opening the review screen", async () => {
    const api = fakeApi([pullRequest({ id: "3" })], changed);
    const r = await cli(["pr", "diff", "3", "-R", "demo"], {
      api,
      interactive: true,
      git: { topLevel: async () => null },
    });
    expect(r.reviews).toEqual([]);
    expect(r.out).toContain("-gone");
  });

  it("exits 1 when there is no PR", async () => {
    expect((await cli(["pr", "diff"])).code).toBe(1);
  });
});

const build = (id: string, status: string, commit: string): CiRun => ({
  id,
  status,
  commits: [commit],
  startedAt: new Date("2026-11-15T10:00:00Z"),
  endedAt: status === "IN_PROGRESS" ? undefined : new Date("2026-11-15T10:04:00Z"),
  url: `https://console/${id}`,
});
const ciPrApi = () => fakeApi([pullRequest({ id: "3", sourceCommit: "s1" })]);

describe("CI results in pr view and pr status (ADR 0010)", () => {
  const ci: CiApi = {
    recentBuilds: async () => [
      build("check:2", "FAILED", "s1"),
      build("check:1", "SUCCEEDED", "s0"),
    ],
    recentExecutions: async () => {
      throw Object.assign(
        new Error("not authorized to perform: codepipeline:ListPipelineExecutions"),
        {
          name: "AccessDeniedException",
        },
      );
    },
  };
  const config = { ci: { demo: { codebuild: ["check"], codepipeline: ["release"] } } };

  it("leaves CodeBuild and CodePipeline alone for a repository the config does not list", async () => {
    const r = await cli(["pr", "view", "--json"], {
      api: ciPrApi(),
      config: { ci: { other: { codebuild: ["x"] } } },
    });
    expect(json(r.out).checks).toBeNull();
    expect(r.ciOptions).toEqual([]);
    expect((await cli(["pr", "view"], { api: ciPrApi() })).out).not.toContain("CI:");
  });

  it("prints each run on the PR's source commit in pr view", async () => {
    const r = await cli(["pr", "view"], { api: ciPrApi(), config, ci });
    expect(r.ciOptions).toEqual([{ region: "ap-northeast-1" }]);
    expect(r.out.split("\n").slice(3, 6)).toEqual([
      "CI: ✗ fail",
      "  ✗  codebuild check       FAILED 2026-11-15T10:00:00Z  https://console/check:2",
      "  !  codepipeline release                               Access denied: not authorized to perform: codepipeline:ListPipelineExecutions",
    ]);
  });

  it("puts checks in pr view JSON", async () => {
    const r = await cli(["pr", "view", "--json"], { api: ciPrApi(), config, ci });
    expect(json(r.out).checks).toEqual({
      state: "fail",
      commit: "s1",
      runs: [
        {
          provider: "codebuild",
          name: "check",
          state: "fail",
          status: "FAILED",
          id: "check:2",
          startedAt: "2026-11-15T10:00:00Z",
          endedAt: "2026-11-15T10:04:00Z",
          url: "https://console/check:2",
        },
        {
          provider: "codepipeline",
          name: "release",
          state: "error",
          status: null,
          id: null,
          startedAt: null,
          endedAt: null,
          url: null,
          message: "Access denied: not authorized to perform: codepipeline:ListPipelineExecutions",
        },
      ],
    });
  });

  it("adds a CI line to pr status, and says when no run matched", async () => {
    const quiet = { ci: { demo: { codebuild: ["check"] } } };
    const none: CiApi = {
      recentBuilds: async () => [build("check:1", "SUCCEEDED", "other")],
      recentExecutions: async () => [],
    };
    const r = await cli(["pr", "status"], { api: ciPrApi(), config: quiet, ci: none });
    expect(r.out).toContain(
      "  CI:             · none\n    ·  codebuild check    no run on s1 among the newest 20",
    );
    const j = json(
      (await cli(["pr", "status", "--json"], { api: ciPrApi(), config: quiet, ci: none })).out,
    );
    expect(j.checks).toMatchObject({ state: "none", runs: [{ state: "none", startedAt: null }] });
  });

  it("hands the review screen a CI loader for the same account", async () => {
    const r = await cli(["pr", "view", "3"], { api: ciPrApi(), config, ci, interactive: true });
    const checks = await r.reviews[0]?.checks?.({ repository: "demo", sourceCommit: "s1" });
    expect(checks?.state).toBe("fail");
    expect(r.ciOptions).toEqual([{ region: "ap-northeast-1" }]);
  });

  it("hands the top-level views a CI loader, created only when used", async () => {
    const r = await cli(["branch"], { api: ciPrApi(), config, ci, interactive: true });
    expect(r.ciOptions).toEqual([]);
    const checks = await r.tops[0]?.checks?.({ repository: "demo", sourceCommit: "s1" });
    expect(checks?.state).toBe("fail");
    expect(r.ciOptions).toEqual([{ region: "ap-northeast-1" }]);
  });

  it("adds the CI state to lazycc status for the listed repository", async () => {
    const api = fakeApi(
      [
        pullRequest({
          id: "3",
          sourceCommit: "s1",
          authorArn: "arn:aws:iam::123456789012:user/me",
        }),
      ],
      {
        callerArn: async () => "arn:aws:iam::123456789012:user/me",
      },
    );
    const r = await cli(["status", "--json", "-R", "demo"], { api, config, ci });
    expect(json(r.out).mine[0].checks).toBe("fail");
    const text = await cli(["status", "-R", "demo"], { api, config, ci });
    expect(text.out).toContain("CI ✗ fail");
    // The row only shows a mark: why a lookup failed goes to stderr, once per
    // repository, without failing the command (CI is optional).
    expect(text.err).toBe(
      "lazycc: demo: CI codepipeline release: Access denied: not authorized to perform: codepipeline:ListPipelineExecutions",
    );
    expect(text.code).toBe(0);
  });

  it("does not look for CI when the branch has no PR", async () => {
    const r = await cli(["pr", "status", "--json"], { config, ci });
    expect(json(r.out)).toEqual({ branch: "topic", pullRequest: null });
    expect(r.ciOptions).toEqual([]);
  });
});

describe("pr status", () => {
  it("prints approvals, rules and conflicts", async () => {
    const api = fakeApi([pullRequest({ id: "3" })]);
    const r = await cli(["pr", "status"], { api });
    expect(r.out.split("\n")).toEqual([
      "A pull request #3 (topic → main)",
      "  approval rules: ✓ one, ✗ two",
      "  approved by:    Dev/bob",
      "  conflicts:      none",
      "  https://ap-northeast-1.console.aws.amazon.com/codesuite/codecommit/repositories/demo/pull-requests/3/details?region=ap-northeast-1",
    ]);
  });

  it("covers no rules, overridden rules, no approvals and conflicts", async () => {
    const none = fakeApi([pullRequest({ id: "3" })], {
      evaluateApprovalRules: async () => ({
        approved: true,
        overridden: false,
        satisfied: [],
        notSatisfied: [],
      }),
      approvers: async () => [],
      mergeable: async () => false,
    });
    const r = await cli(["pr", "status"], { api: none });
    expect(r.out).toContain("approval rules: no approval rules");
    expect(r.out).toContain("approved by:    none");
    expect(r.out).toContain("conflicts:      yes, cannot merge cleanly");
    const overridden = fakeApi([pullRequest({ id: "3" })], {
      evaluateApprovalRules: async () => ({
        approved: true,
        overridden: true,
        satisfied: [],
        notSatisfied: ["x"],
      }),
    });
    expect((await cli(["pr", "status"], { api: overridden })).out).toContain(
      "approval rules: overridden",
    );
  });

  it("names who overrode the rules, in text and JSON", async () => {
    const api = fakeApi([pullRequest({ id: "3" })], {
      evaluateApprovalRules: async () => ({
        approved: true,
        overridden: true,
        satisfied: [],
        notSatisfied: ["x"],
      }),
      overrideState: async () => ({
        overridden: true,
        overrider: "arn:aws:sts::123456789012:assumed-role/Dev/carol",
      }),
    });
    expect((await cli(["pr", "status"], { api })).out).toContain(
      "approval rules: overridden by Dev/carol",
    );
    expect(json((await cli(["pr", "status", "--json"], { api })).out)).toMatchObject({
      overriddenBy: "arn:aws:sts::123456789012:assumed-role/Dev/carol",
    });
  });

  it("still prints the status when who overrode cannot be read", async () => {
    const api = fakeApi([pullRequest({ id: "3" })], {
      evaluateApprovalRules: async () => ({
        approved: true,
        overridden: true,
        satisfied: [],
        notSatisfied: ["x"],
      }),
      overrideState: async () => {
        throw Object.assign(new Error("denied"), { name: "AccessDeniedException" });
      },
    });
    const r = await cli(["pr", "status"], { api });
    expect(r.code).toBe(0);
    expect(r.out).toContain("approval rules: overridden\n");
  });

  it("does not ask who overrode when the rules are not overridden", async () => {
    let asked = false;
    const api = fakeApi([pullRequest({ id: "3" })], {
      overrideState: async () => {
        asked = true;
        return { overridden: false };
      },
    });
    expect(json((await cli(["pr", "status", "--json"], { api })).out)).toMatchObject({
      overriddenBy: null,
    });
    expect(asked).toBe(false);
  });

  it("says when the branch has no PR, in text and JSON", async () => {
    expect(await cli(["pr", "status"])).toMatchObject({
      code: 0,
      out: "No open pull request from topic.",
    });
    expect(json((await cli(["pr", "status", "--json"])).out)).toEqual({
      branch: "topic",
      pullRequest: null,
    });
  });

  it("prints JSON", async () => {
    const api = fakeApi([pullRequest({ id: "3" })]);
    expect(json((await cli(["pr", "status", "--json"], { api })).out)).toMatchObject({
      branch: "topic",
      pullRequest: { id: "3" },
      approvedBy: ["arn:aws:sts::123456789012:assumed-role/Dev/bob"],
      approvalRules: { satisfied: ["one"], notSatisfied: ["two"] },
      mergeable: true,
    });
  });
});

describe("pr checkout", () => {
  it("switches to the PR's branch and says so on stderr", async () => {
    const api = fakeApi([pullRequest({ id: "6", sourceBranch: "feature/y" })]);
    const switched: string[] = [];
    const r = await cli(["pr", "checkout", "6"], {
      api,
      git: { resolveCommit: async () => null, switchBranch: async (b) => void switched.push(b) },
    });
    expect(r).toMatchObject({ code: 0, out: "" });
    expect(r.err).toBe("Switched to a new branch feature/y tracking origin/feature/y (#6).");
    expect(switched).toEqual(["feature/y"]);
  });

  it("prints JSON, and reports an updated existing branch", async () => {
    const api = fakeApi([pullRequest({ id: "6" })]);
    const r = await cli(["pr", "checkout", "6", "--json"], { api });
    expect(json(r.out)).toMatchObject({
      branch: "topic",
      created: false,
      pullRequest: { id: "6" },
    });
    expect((await cli(["pr", "checkout", "6"], { api })).err).toBe(
      "Switched to topic, up to date with origin/topic (#6).",
    );
  });

  it("does not call a branch with unpushed commits up to date", async () => {
    const api = fakeApi([pullRequest({ id: "6" })]);
    const git = { resolveCommit: async (ref: string) => (ref === "HEAD" ? "local" : "remote") };
    expect((await cli(["pr", "checkout", "6"], { api, git })).err).toBe(
      "Switched to topic, ahead of origin/topic (#6).",
    );
  });

  it("needs an id", async () => {
    const r = await cli(["pr", "checkout"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("pr checkout needs a pull request id");
  });
});

const commentApi = () => fakeApi([pullRequest({ id: "6", title: "Add \x1b[2Jthing" })]);

describe("pr comment", () => {
  it("posts --body and prints where", async () => {
    const a = commentApi();
    const r = await cli(["pr", "comment", "6", "-b", "LGTM"], { api: a });
    expect(r.code).toBe(0);
    expect(a.writes).toEqual(["comment 6 LGTM"]);
    expect(r.out.split("\n")).toEqual([
      "Commented on #6 Add ^[[2Jthing",
      "https://ap-northeast-1.console.aws.amazon.com/codesuite/codecommit/repositories/demo/pull-requests/6/details?region=ap-northeast-1",
    ]);
  });

  it("reads --body-file, and prints JSON", async () => {
    const a = commentApi();
    const r = await cli(["pr", "comment", "6", "-F", "note.md", "--json"], {
      api: a,
      files: { "note.md": "\nLooks good.\n" },
    });
    expect(a.writes).toEqual(["comment 6 Looks good."]);
    expect(json(r.out)).toMatchObject({ commentId: "c1", pullRequest: { id: "6" } });
  });

  it("reads -F - from stdin, like gh", async () => {
    const a = commentApi();
    const r = await cli(["pr", "comment", "6", "-F", "-"], { api: a, stdin: "Piped.\n" });
    expect(r.code).toBe(0);
    expect(a.writes).toEqual(["comment 6 Piped."]);
  });

  it("opens the editor on a terminal, and gives up on an empty comment", async () => {
    const a = commentApi();
    await cli(["pr", "comment", "6"], { api: a, interactive: true, edit: async () => "Hi\n" });
    expect(a.writes).toEqual(["comment 6 Hi"]);
    const r = await cli(["pr", "comment", "6"], { api: a, interactive: true });
    expect(r).toMatchObject({ code: 1, err: "lazycc: Aborted: the comment is empty." });
    expect(a.writes).toHaveLength(1);
  });

  it("defaults to the current branch's PR inside a clone", async () => {
    const a = fakeApi([pullRequest({ id: "3" })]);
    await cli(["pr", "comment", "-b", "x"], { api: a });
    expect(a.writes).toEqual(["comment 3 x"]);
  });

  it.each([
    [["pr", "comment", "6"], "Not a terminal: pass --body or --body-file"],
    [
      ["pr", "comment", "6", "-b", "a", "-F", "f"],
      "--body and --body-file cannot be used together",
    ],
    [["pr", "comment", "x", "-b", "a"], "Not a pull request id: x"],
  ])("exits 2 for %j", async (args, message) => {
    const r = await cli(args, { api: commentApi() });
    expect(r.code).toBe(2);
    expect(r.err).toContain(message);
  });

  it("exits 1 for a missing body file", async () => {
    const r = await cli(["pr", "comment", "6", "-F", "nope.md"], { api: commentApi() });
    expect(r).toMatchObject({ code: 1, err: "lazycc: --body-file: nope.md does not exist" });
  });
});

const thread = (
  comments: object[],
  location: CommentThread["location"] = null,
  outdated = false,
) => ({
  location,
  ...(outdated ? { outdated } : {}),
  comments,
});
const commentsOf6 = () => [
  thread([
    {
      commentId: "k1",
      content: "Why \x1b[2Jthis?\nSecond line.",
      authorArn: "arn:aws:iam::123456789012:user/bob",
      creationDate: new Date("2026-11-03T00:00:00Z"),
    },
    {
      commentId: "k2",
      content: "Because.",
      authorArn: "arn:aws:iam::123456789012:user/me",
      creationDate: new Date("2026-11-03T01:00:00Z"),
      inReplyTo: "k1",
    },
  ]),
  thread(
    [
      {
        commentId: "k3",
        authorArn: "arn:aws:iam::123456789012:user/me",
        creationDate: new Date("2026-11-04T00:00:00Z"),
        deleted: true,
      },
    ],
    { filePath: "src/a.ts", filePosition: 12, relativeFileVersion: "BEFORE" },
    true,
  ),
];

describe("pr comment on a line, as a reply, edited or deleted", () => {
  it("comments on a line of the new side, and of the old with --before", async () => {
    const review = fakeReviewApi();
    const r = await cli(["pr", "comment", "6", "--path", "src/a.ts", "--line", "3", "-b", "Nit"], {
      api: commentApi(),
      review,
    });
    expect(r.code).toBe(0);
    expect(r.out.split("\n")[0]).toBe("Commented on src/a.ts:3 in #6 Add ^[[2Jthing");
    const old = await cli(
      ["pr", "comment", "6", "--path", "a", "--line", "1", "--before", "-b", "Old"],
      { api: commentApi(), review },
    );
    expect(old.out.split("\n")[0]).toBe("Commented on a:1 (before) in #6 Add ^[[2Jthing");
    expect(review.writes).toEqual(["comment 6 src/a.ts:3:AFTER Nit", "comment 6 a:1:BEFORE Old"]);
    expect(r.reviewOptions).toEqual([{ region: "ap-northeast-1" }]);
  });

  it("prints an inline comment's place in JSON", async () => {
    const r = await cli(["pr", "comment", "6", "--path", "a", "--line", "2", "-b", "x", "--json"], {
      api: commentApi(),
    });
    expect(json(r.out)).toMatchObject({
      action: "comment",
      commentId: "n1",
      location: { path: "a", line: 2, side: "after" },
      pullRequest: { id: "6" },
    });
  });

  it("does not open the review client for a comment on the whole PR", async () => {
    const r = await cli(["pr", "comment", "6", "-b", "x"], { api: commentApi() });
    expect(r.reviewOptions).toEqual([]);
  });

  it("replies to a comment of the PR", async () => {
    const review = fakeReviewApi(commentsOf6());
    const r = await cli(["pr", "comment", "6", "--reply-to", "k1", "-b", "Thanks", "--json"], {
      api: commentApi(),
      review,
    });
    expect(r.code).toBe(0);
    expect(review.writes).toEqual(["reply k1 Thanks"]);
    expect(json(r.out)).toMatchObject({ action: "reply", commentId: "n1", inReplyTo: "k1" });
  });

  it("refuses a comment id that is not on the PR, before writing", async () => {
    const review = fakeReviewApi(commentsOf6());
    for (const flag of ["--reply-to", "--edit", "--delete"]) {
      const r = await cli(
        ["pr", "comment", "6", flag, "nope", ...(flag === "--delete" ? ["--yes"] : ["-b", "x"])],
        {
          api: commentApi(),
          review,
        },
      );
      expect(r).toMatchObject({
        code: 1,
        err: "lazycc: #6 has no comment nope. Run `lazycc pr view 6 --comments` for the ids.",
      });
    }
    expect(review.writes).toEqual([]);
  });

  it("edits a comment, starting the editor from its text", async () => {
    const review = fakeReviewApi(commentsOf6());
    const edits: string[] = [];
    const r = await cli(["pr", "comment", "6", "--edit", "k2"], {
      api: commentApi(),
      review,
      interactive: true,
      edit: async (text) => {
        edits.push(text);
        return "Because it is faster.\n";
      },
    });
    expect(r.code).toBe(0);
    expect(edits).toEqual(["Because."]);
    expect(review.writes).toEqual(["edit k2 Because it is faster."]);
    expect(r.out.split("\n")[0]).toBe("Edited comment k2 on #6 Add ^[[2Jthing");
  });

  it("gives up on an unchanged edit, and on a deleted comment", async () => {
    const review = fakeReviewApi(commentsOf6());
    const untouched = await cli(["pr", "comment", "6", "--edit", "k1"], {
      api: commentApi(),
      review,
      interactive: true,
    });
    expect(untouched.err).toBe("lazycc: Aborted: the comment is unchanged.");
    const same = await cli(["pr", "comment", "6", "--edit", "k2", "-b", "Because."], {
      api: commentApi(),
      review,
    });
    expect(same).toMatchObject({ code: 1, err: "lazycc: Aborted: the comment is unchanged." });
    const gone = await cli(["pr", "comment", "6", "--edit", "k3", "-b", "x"], {
      api: commentApi(),
      review,
    });
    expect(gone).toMatchObject({ code: 1, err: "lazycc: Comment k3 is deleted." });
    expect(review.writes).toEqual([]);
  });

  it("deletes after asking on a terminal, and with --yes without asking", async () => {
    const review = fakeReviewApi(commentsOf6());
    const asked = await cli(["pr", "comment", "6", "--delete", "k1"], {
      api: commentApi(),
      review,
      interactive: true,
    });
    expect(asked.confirms).toEqual(["Delete comment k1 (bob: Why ^[[2Jthis?)?"]);
    expect(asked.out.split("\n")[0]).toBe("Deleted comment k1 on #6 Add ^[[2Jthing");
    const r = await cli(["pr", "comment", "6", "--delete", "k2", "--yes", "--json"], {
      api: commentApi(),
      review,
    });
    expect(r.confirms).toEqual([]);
    expect(json(r.out)).toMatchObject({ action: "delete", commentId: "k2" });
    expect(review.writes).toEqual(["delete k1", "delete k2"]);
  });

  it("keeps the comment when the question is declined, or it is already deleted", async () => {
    const review = fakeReviewApi(commentsOf6());
    const deps = { api: commentApi(), review, interactive: true };
    const declined = await cli(["pr", "comment", "6", "--delete", "k1"], {
      ...deps,
      confirm: false,
    });
    expect(declined).toMatchObject({
      code: 1,
      err: "lazycc: Aborted: the comment was not deleted.",
    });
    const gone = await cli(["pr", "comment", "6", "--delete", "k3"], deps);
    expect(gone).toMatchObject({ code: 1, err: "lazycc: Comment k3 is already deleted." });
    expect(review.writes).toEqual([]);
  });

  it.each([
    [["--reply-to", "k1", "--edit", "k2"], "--reply-to and --edit cannot be used together"],
    [["--edit", "", "-b", "x"], "--edit needs a comment id"],
    [
      ["--reply-to", "k1", "--path", "a", "--line", "1"],
      "--path and --line cannot be used with --reply-to",
    ],
    [["--path", "a", "-b", "x"], "--path needs --line"],
    [["--line", "1", "-b", "x"], "--line needs --path"],
    [["--before", "-b", "x"], "--line needs --path"],
    [["--path", "", "--line", "3", "-b", "x"], "--path needs a file path"],
    [["--path", "a", "--line", "0", "-b", "x"], "--line must be a positive integer: 0"],
    [["--path", "a", "--line", "1e1", "-b", "x"], "--line must be a positive integer: 1e1"],
    [["--yes", "-b", "x"], "--yes goes with --delete"],
    [["--delete", "k1", "--yes", "-b", "x"], "--delete takes no --body or --body-file"],
    [["--delete", "k1"], "Not a terminal: pass --yes to delete without confirming"],
    [["--reply-to", "k1"], "Not a terminal: pass --body or --body-file"],
  ])("exits 2 for %j without calling AWS", async (flags, message) => {
    const r = await cli(["pr", "comment", "6", ...flags], { api: commentApi() });
    expect(r.code).toBe(2);
    expect(r.err).toContain(message);
    expect(r.apiOptions).toEqual([]);
  });
});

describe("pr view --comments", () => {
  it("prints the threads with the ids pr comment takes", async () => {
    const r = await cli(["pr", "view", "6", "--comments"], {
      api: commentApi(),
      review: fakeReviewApi(commentsOf6()),
    });
    expect(r.code).toBe(0);
    expect(r.out.split("\n").slice(-13)).toEqual([
      "",
      "Comments:",
      "",
      "General",
      "  bob  2026-11-03T00:00:00Z  k1",
      "    Why ^[[2Jthis?",
      "    Second line.",
      "    me  2026-11-03T01:00:00Z  k2",
      "      Because.",
      "",
      "src/a.ts:12 (before) (outdated)",
      "  me  2026-11-04T00:00:00Z  k3",
      "    (deleted)",
    ]);
  });

  it("says when there are none, and prints on a terminal too", async () => {
    const r = await cli(["pr", "view", "6", "--comments"], {
      api: commentApi(),
      interactive: true,
    });
    expect(r.reviews).toEqual([]);
    expect(r.out.split("\n").slice(-2)).toEqual(["", "No comments."]);
  });

  it("adds the comments to the JSON, one entry each", async () => {
    const r = await cli(["pr", "view", "6", "--comments", "--json"], {
      api: commentApi(),
      review: fakeReviewApi(commentsOf6()),
    });
    const out = json(r.out);
    expect(out).toMatchObject({ id: "6", checks: null });
    expect(out.comments).toEqual([
      {
        id: "k1",
        author: "arn:aws:iam::123456789012:user/bob",
        content: "Why \x1b[2Jthis?\nSecond line.",
        deleted: false,
        inReplyTo: null,
        location: null,
        outdated: false,
        createdAt: "2026-11-03T00:00:00Z",
        updatedAt: null,
      },
      expect.objectContaining({ id: "k2", inReplyTo: "k1" }),
      expect.objectContaining({
        id: "k3",
        content: null,
        deleted: true,
        location: { path: "src/a.ts", line: 12, side: "before" },
        outdated: true,
      }),
    ]);
  });

  it("leaves comments out of the JSON without the flag", async () => {
    const r = await cli(["pr", "view", "6", "--json"], { api: commentApi() });
    expect(json(r.out).comments).toBeUndefined();
    expect(r.reviewOptions).toEqual([]);
  });
});

const detail = (sourceCommit: string) => ({
  getPullRequestDetail: async () => ({
    pullRequest: {
      pullRequestId: "6",
      pullRequestTargets: [{ destinationCommit: "d1", sourceCommit }],
    },
    differences: [{ afterBlob: { blobId: "b2", path: "a.ts" } }],
    commentThreads: [],
  }),
});

describe("pr drafts", () => {
  const tip = { beforeCommitId: "d1", afterCommitId: "s1" };
  const KEY = "ap-northeast-1/123456789012/6";
  const inline = (lineText: string, commits = tip) =>
    newDraft(
      "Rename this.",
      {
        kind: "inline",
        location: { filePath: "a.ts", filePosition: 2, relativeFileVersion: "AFTER", lineText },
      },
      commits,
    );
  const reply = newDraft(
    "Agreed.",
    { kind: "reply", inReplyTo: "k1", replyTo: { author: "bob", excerpt: "Why?" } },
    tip,
  );
  const general = newDraft("Looks good\nover all.", { kind: "general" }, tip);
  function withDrafts(...drafts: unknown[]) {
    const state = fakeState();
    state.draftLists.set(KEY, JSON.parse(JSON.stringify(drafts)));
    return state;
  }

  it("lists the PR's drafts in posting order", async () => {
    const d = inline("let x");
    const r = await cli(["pr", "drafts", "6"], {
      api: commentApi(),
      state: withDrafts(general, d, reply),
    });
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toEqual([
      `${general.id.slice(0, 8)}  general       Looks good`,
      `${d.id.slice(0, 8)}  a.ts:2        Rename this.`,
      `${reply.id.slice(0, 8)}  reply to bob  Agreed.`,
    ]);
    expect(r.reviewOptions).toEqual([]);
  });

  it("lists them as JSON", async () => {
    const d = inline("let x");
    const r = await cli(["pr", "drafts", "6", "--json"], {
      api: commentApi(),
      state: withDrafts(d, reply),
    });
    expect(json(r.out)).toEqual([
      {
        id: d.id,
        kind: "inline",
        content: "Rename this.",
        createdAt: d.createdAt,
        location: { path: "a.ts", line: 2, side: "after" },
        inReplyTo: null,
        problem: null,
      },
      expect.objectContaining({ kind: "reply", inReplyTo: "k1", location: null }),
    ]);
  });

  it("says when there are none", async () => {
    const r = await cli(["pr", "drafts", "6", "--submit"], { api: commentApi() });
    expect(r).toMatchObject({ code: 0, out: "", err: "No drafts on #6." });
    expect(r.reviewOptions).toEqual([]);
  });

  it("posts them in order with --submit, and keeps none", async () => {
    const state = withDrafts(general, inline("let x"), reply);
    const review = fakeReviewApi([], detail("s1"));
    const r = await cli(["pr", "drafts", "6", "--submit"], { api: commentApi(), review, state });
    expect(r.code).toBe(0);
    expect(review.writes).toEqual([
      "comment 6 Looks good\nover all.",
      "comment 6 a.ts:2:AFTER Rename this.",
      "reply k1 Agreed.",
    ]);
    expect(r.out.split("\n")[0]).toBe("Posted 3 drafts on #6 Add ^[[2Jthing");
    expect(state.draftLists.has(KEY)).toBe(false);
  });

  it("leaves a draft whose line changed in new commits, and exits 1", async () => {
    const state = withDrafts(inline("let x"), general);
    // Outside a clone the line is read from CodeCommit.
    const review = fakeReviewApi([], detail("s2"), { b2: "one\nlet y\n" });
    const r = await cli(
      ["pr", "drafts", "6", "-R", "demo", "--region", "ap-northeast-1", "--submit", "--json"],
      {
        api: commentApi(),
        review,
        git: { topLevel: async () => null },
        state,
      },
    );
    expect(r.code).toBe(1);
    expect(review.writes).toEqual(["comment 6 Looks good\nover all."]);
    expect(json(r.out)).toMatchObject({
      posted: 1,
      remaining: [{ kind: "inline", problem: { kind: "moved" } }],
    });
    expect(r.err).toBe(
      "lazycc: 1 draft not posted: its line changed in new commits. Check it in `lazycc pr view 6` (D).",
    );
    expect(state.draftLists.get(KEY)).toHaveLength(1);
  });

  it("moves a draft onto new commits when its line still reads the same", async () => {
    // Inside a clone the line is read with git, as the review screen reads it.
    const review = fakeReviewApi([], detail("s2"));
    const r = await cli(["pr", "drafts", "6", "--submit"], {
      api: commentApi(),
      review,
      git: { blob: async () => Buffer.from("one\r\nlet x\r\n") },
      state: withDrafts(inline("let x")),
    });
    expect(r.code).toBe(0);
    expect(review.writes).toEqual(["comment 6 a.ts:2:AFTER Rename this."]);
  });

  it("stops at the first refusal, keeping it and the rest", async () => {
    const state = withDrafts(general, reply);
    const review = fakeReviewApi([], {
      ...detail("s1"),
      postComment: async () => {
        throw Object.assign(new Error("too long"), {
          name: "CommentContentSizeLimitExceededException",
          $metadata: { httpStatusCode: 400 },
        });
      },
    });
    const r = await cli(["pr", "drafts", "6", "--submit"], { api: commentApi(), review, state });
    expect(r.code).toBe(1);
    expect(r.out.split("\n")[0]).toBe("Posted 0 drafts on #6 Add ^[[2Jthing");
    expect(r.err).toBe(
      `lazycc: stopped at draft ${general.id.slice(0, 8)}: The comment is over CodeCommit's 10,240 character limit.`,
    );
    expect(state.draftLists.get(KEY)).toHaveLength(2);
  });

  it("says when drafts written by another version are kept", async () => {
    const r = await cli(["pr", "drafts", "6"], {
      api: commentApi(),
      state: withDrafts(general, { id: "x", future: true }),
    });
    expect(r.err).toBe("lazycc: 1 draft written by another lazycc version kept, not shown.");
  });
});

describe("pr approve", () => {
  it("approves, and revokes with --revoke", async () => {
    const a = fakeApi([pullRequest({ id: "6" })]);
    const r = await cli(["pr", "approve", "6"], { api: a });
    expect(r).toMatchObject({ code: 0 });
    expect(r.out.split("\n")[0]).toBe("Approved #6 A pull request");
    const v = await cli(["pr", "approve", "6", "--revoke", "--json"], { api: a });
    expect(json(v.out)).toMatchObject({ approved: false, pullRequest: { id: "6" } });
    expect(a.writes).toEqual(["approve 6", "revoke 6"]);
  });

  it("says so when you approve your own PR", async () => {
    const a = fakeApi([pullRequest({ id: "6" })], {
      setApproval: async () => {
        throw Object.assign(new Error("author"), {
          name: "PullRequestCannotBeApprovedByAuthorException",
        });
      },
    });
    const r = await cli(["pr", "approve", "6"], { api: a });
    expect(r).toMatchObject({ code: 1 });
    expect(r.err).toContain("You cannot approve your own pull request");
  });
});

describe("unread after the user's own write (#127)", () => {
  const before = new Date("2026-12-01T10:00:00Z");
  const after = new Date("2026-12-01T10:05:00Z");
  const KEY = "ap-northeast-1/123456789012/6";
  /**
   * A PR whose lastActivityDate moves with each write, as CodeCommit's does:
   * writes through `review` (replies, edits, drafts) count too.
   */
  function movingApi(overrides: Partial<CodeCommitApi> = {}, review?: FakeReviewApi) {
    const pr = pullRequest({
      id: "6",
      title: "Old",
      description: "Body",
      lastActivityDate: before,
    });
    const written = () => a.writes.length + (review?.writes.length ?? 0) > 0;
    const a: FakeApi = fakeApi([pr], {
      getPullRequests: async () => [written() ? { ...pr, lastActivityDate: after } : pr],
      ...overrides,
    });
    return a;
  }
  const general = newDraft(
    "Looks good.",
    { kind: "general" },
    { beforeCommitId: "d1", afterCommitId: "s1" },
  );

  it.each([
    ["pr comment", ["pr", "comment", "6", "-b", "LGTM"]],
    ["pr comment --reply-to", ["pr", "comment", "6", "--reply-to", "k1", "-b", "Yes"]],
    ["pr comment --edit", ["pr", "comment", "6", "--edit", "k2", "-b", "Fixed"]],
    ["pr comment --delete", ["pr", "comment", "6", "--delete", "k2", "--yes"]],
    ["pr drafts --submit", ["pr", "drafts", "6", "--submit"]],
    ["pr edit -t", ["pr", "edit", "6", "-t", "New"]],
    ["pr edit -b", ["pr", "edit", "6", "-b", "New body"]],
    ["pr approve", ["pr", "approve", "6"]],
    ["pr approve --revoke", ["pr", "approve", "6", "--revoke"]],
    ["pr close", ["pr", "close", "6"]],
  ])("%s marks the read PR read up to its lastActivityDate read back", async (_name, args) => {
    const state = fakeState();
    state.seenAt.set(KEY, before);
    state.draftLists.set(KEY, JSON.parse(JSON.stringify([general])));
    const review = fakeReviewApi(commentsOf6(), detail("s1"));
    const r = await cli(args, { api: movingApi({}, review), review, state });
    expect(r.code).toBe(0);
    expect(state.seenAt.get(KEY)).toEqual(after);
  });

  it.each([
    ["pr edit with nothing changed", ["pr", "edit", "6", "-t", "Old"]],
    ["pr drafts --submit with nothing posted", ["pr", "drafts", "6", "--submit"]],
  ])("%s reads nothing back and marks nothing", async (_name, args) => {
    const state = fakeState();
    state.seenAt.set(KEY, before);
    let reads = 0;
    const api = movingApi({
      getPullRequests: async () => {
        reads++;
        return [pullRequest({ id: "6", title: "Old", lastActivityDate: before })];
      },
    });
    const r = await cli(args, { api, review: fakeReviewApi([], detail("s1")), state });
    expect(r.code).toBe(0);
    expect(reads).toBe(1);
    expect(state.seenAt.get(KEY)).toEqual(before);
  });

  it.each([
    ["pr comment --reply-to", ["pr", "comment", "6", "--reply-to", "k1", "-b", "Yes"]],
    ["pr drafts --submit", ["pr", "drafts", "6", "--submit"]],
    ["pr edit", ["pr", "edit", "6", "-t", "New"]],
  ])("%s leaves someone else's unread activity unread", async (_name, args) => {
    const state = fakeState();
    const earlier = new Date("2026-12-01T09:00:00Z");
    state.seenAt.set(KEY, earlier);
    state.draftLists.set(KEY, JSON.parse(JSON.stringify([general])));
    const review = fakeReviewApi(commentsOf6(), detail("s1"));
    const r = await cli(args, { api: movingApi({}, review), review, state });
    expect(r.code).toBe(0);
    expect(state.seenAt.get(KEY)).toEqual(earlier);
  });

  it.each([
    ["pr comment", ["pr", "comment", "6"]],
    ["pr edit", ["pr", "edit", "6"]],
  ])("%s leaves a comment someone posts while the editor is open unread", async (_name, args) => {
    const state = fakeState();
    state.seenAt.set(KEY, before);
    const during = new Date("2026-12-01T10:02:00Z");
    let edited = false;
    const pr = pullRequest({
      id: "6",
      title: "Old",
      description: "Body",
      lastActivityDate: before,
    });
    const a: FakeApi = fakeApi([pr], {
      getPullRequests: async () => [
        { ...pr, lastActivityDate: a.writes.length > 0 ? after : edited ? during : before },
      ],
    });
    const edit = async (text: string) => {
      edited = true;
      return text.startsWith("Old") ? "New title\n\nBody\n" : "From the editor\n";
    };
    const r = await cli(args, { api: a, state, interactive: true, edit });
    expect(r.code).toBe(0);
    expect(state.seenAt.get(KEY)).toEqual(before);
  });

  it("leaves someone else's unread activity unread", async () => {
    const state = fakeState();
    state.seenAt.set(KEY, new Date("2026-12-01T09:00:00Z"));
    await cli(["pr", "comment", "6", "-b", "LGTM"], { api: movingApi(), state });
    expect(state.seenAt.get(KEY)).toEqual(new Date("2026-12-01T09:00:00Z"));
  });

  it("marks one's own PR never opened, with nothing on it since it was created", async () => {
    const state = fakeState();
    const mine = pullRequest({
      id: "6",
      authorArn: "arn:aws:iam::123456789012:user/me",
      creationDate: before,
      lastActivityDate: before,
    });
    const a: FakeApi = fakeApi([mine], {
      getPullRequests: async () => [
        a.writes.length === 0 ? mine : pullRequest({ ...mine, lastActivityDate: after }),
      ],
    });
    await cli(["pr", "comment", "6", "-b", "note"], { api: a, state });
    expect(state.seenAt.get(KEY)).toEqual(after);
  });

  it("pr drafts --submit marks the PR read when saving fails after a draft was posted", async () => {
    const state = fakeState();
    state.seenAt.set(KEY, before);
    state.draftLists.set(KEY, JSON.parse(JSON.stringify([general])));
    const update = state.drafts.update;
    let saves = 0;
    state.drafts.update = async (k, change) => {
      if (saves++ === 2) throw new Error("disk full");
      return update(k, change);
    };
    const review = fakeReviewApi(commentsOf6(), detail("s1"));
    const r = await cli(["pr", "drafts", "6", "--submit"], {
      api: movingApi({}, review),
      review,
      state,
    });
    expect(review.writes).toHaveLength(1);
    expect(r.code).toBe(1);
    expect(state.seenAt.get(KEY)).toEqual(after);
  });

  it("still succeeds, unmarked, when the read-back fails", async () => {
    const state = fakeState();
    state.seenAt.set(KEY, before);
    let reads = 0;
    const a = movingApi({
      getPullRequests: async (ids) => {
        if (reads++ > 0) throw new Error("throttled");
        return [pullRequest({ id: ids[0]!, lastActivityDate: before })];
      },
    });
    const r = await cli(["pr", "comment", "6", "-b", "LGTM"], { api: a, state });
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(state.seenAt.get(KEY)).toEqual(before);
  });
});

const overrideBlocked = (overrides: Partial<CodeCommitApi> = {}) =>
  fakeApi([pullRequest({ id: "6" })], overrides);
const overrideEvaluation = (overridden: boolean, notSatisfied: string[]) => ({
  evaluateApprovalRules: async () => ({
    approved: overridden || notSatisfied.length === 0,
    overridden,
    satisfied: [],
    notSatisfied,
  }),
});

describe("pr override", () => {
  it("overrides the rules a PR does not satisfy", async () => {
    const a = overrideBlocked();
    const r = await cli(["pr", "override", "6"], { api: a });
    expect(r).toMatchObject({ code: 0 });
    expect(r.out.split("\n")[0]).toBe("Overrode the approval rules of #6 A pull request");
    expect(a.writes).toEqual(["override 6"]);
  });

  it("revokes an override with --revoke, and prints JSON", async () => {
    const a = overrideBlocked(overrideEvaluation(true, ["two"]));
    const r = await cli(["pr", "override", "6", "--revoke"], { api: a });
    expect(r.out.split("\n")[0]).toBe("Revoked the approval rule override of #6 A pull request");
    const v = await cli(["pr", "override", "6", "--revoke", "--json"], { api: a });
    expect(json(v.out)).toMatchObject({
      overridden: false,
      changed: true,
      pullRequest: { id: "6" },
    });
    expect(a.writes).toEqual(["revoke-override 6", "revoke-override 6"]);
  });

  it.each([
    [[], true, "#6 is already overridden."],
    [["--revoke"], false, "#6 is not overridden."],
  ])("does nothing when %j finds the PR already that way", async (flags, overridden, message) => {
    const a = overrideBlocked(overrideEvaluation(overridden, ["two"]));
    const r = await cli(["pr", "override", "6", ...flags], { api: a });
    expect(r).toMatchObject({ code: 0, out: "" });
    expect(r.err).toContain(message);
    expect(a.writes).toEqual([]);
    const v = await cli(["pr", "override", "6", ...flags, "--json"], { api: a });
    expect(json(v.out)).toMatchObject({ overridden, changed: false });
  });

  it("refuses when no rule is unsatisfied: there is nothing to override", async () => {
    const a = overrideBlocked(overrideEvaluation(false, []));
    const r = await cli(["pr", "override", "6"], { api: a });
    expect(r.code).toBe(1);
    expect(r.err).toContain("#6 has no unsatisfied approval rules: nothing to override.");
    expect(a.writes).toEqual([]);
  });

  it("treats an override someone else set at the same moment as done", async () => {
    const a = overrideBlocked({
      overrideApprovalRules: async () => {
        throw Object.assign(new Error("set"), { name: "OverrideAlreadySetException" });
      },
    });
    const r = await cli(["pr", "override", "6"], { api: a });
    expect(r).toMatchObject({ code: 0 });
    expect(r.err).toContain("#6 is already overridden.");
  });

  it.each([
    ["RevisionNotCurrentException", "updated since it was read"],
    ["AccessDeniedException", "codecommit:OverridePullRequestApprovalRules"],
  ])("explains %s", async (name, message) => {
    const a = overrideBlocked({
      overrideApprovalRules: async () => {
        throw Object.assign(
          new Error("not authorized to perform: codecommit:OverridePullRequestApprovalRules"),
          { name },
        );
      },
    });
    const r = await cli(["pr", "override", "6"], { api: a });
    expect(r.code).toBe(1);
    expect(r.err).toContain(message);
  });

  it("refuses a closed PR", async () => {
    const a = fakeApi([pullRequest({ id: "6", status: "CLOSED", isMerged: true })]);
    const r = await cli(["pr", "override", "6"], { api: a });
    expect(r.code).toBe(1);
    expect(r.err).toContain("#6 is already merged.");
  });
});

describe("pr merge", () => {
  it.each([
    ["--ff", "fast-forward"],
    ["--squash", "squash"],
    ["--three-way", "three-way"],
  ])("merges with %s", async (flag, strategy) => {
    const a = fakeApi([pullRequest({ id: "6" })]);
    const r = await cli(["pr", "merge", "6", flag], { api: a });
    expect(r.code).toBe(0);
    expect(a.writes).toEqual([`merge 6 ${strategy}`]);
    expect(r.out.split("\n")[0]).toBe(`Merged #6 A pull request into main (${strategy})`);
  });

  it("points to pr override when the approval rules block the merge", async () => {
    const a = fakeApi([pullRequest({ id: "6" })], {
      merge: async () => {
        throw Object.assign(new Error("rules"), {
          name: "PullRequestApprovalRulesNotSatisfiedException",
        });
      },
    });
    const r = await cli(["pr", "merge", "6", "--squash"], { api: a });
    expect(r.code).toBe(1);
    expect(r.err).toContain("lazycc pr override 6");
  });

  it("prints the merged PR as JSON", async () => {
    const r = await cli(["pr", "merge", "6", "--squash", "--json"], {
      api: fakeApi([pullRequest({ id: "6" })]),
    });
    expect(json(r.out)).toMatchObject({ id: "6", status: "MERGED" });
  });

  it.each([
    [[], "Pick a merge strategy: --ff, --squash or --three-way, or set pr.mergeOption"],
    [["--ff", "--squash"], "Pick one merge strategy: --ff, --squash or --three-way"],
  ])("exits 2 for %j", async (flags, message) => {
    const a = fakeApi([pullRequest({ id: "6" })]);
    const r = await cli(["pr", "merge", "6", ...flags], { api: a });
    expect(r.code).toBe(2);
    expect(r.err).toContain(message);
    expect(a.writes).toEqual([]);
  });

  it("accepts exactly one strategy flag, over every combination", async () => {
    const flags = ["--ff", "--squash", "--three-way"];
    for (let mask = 0; mask < 8; mask++) {
      const picked = flags.filter((_, i) => mask & (1 << i));
      const r = await cli(["pr", "merge", "6", ...picked], {
        api: fakeApi([pullRequest({ id: "6" })]),
      });
      expect(r.code).toBe(picked.length === 1 ? 0 : 2);
    }
  });

  it.each([
    ["ff", "fast-forward"],
    ["squash", "squash"],
    ["three-way", "three-way"],
  ] as const)("uses pr.mergeOption %s when no flag is given", async (option, strategy) => {
    const a = fakeApi([pullRequest({ id: "6" })]);
    const r = await cli(["pr", "merge", "6"], { api: a, config: { pr: { mergeOption: option } } });
    expect(r.code).toBe(0);
    expect(a.writes).toEqual([`merge 6 ${strategy}`]);
  });

  it("prefers the flag over pr.mergeOption", async () => {
    const a = fakeApi([pullRequest({ id: "6" })]);
    const r = await cli(["pr", "merge", "6", "--ff"], {
      api: a,
      config: { pr: { mergeOption: "squash" } },
    });
    expect(r.code).toBe(0);
    expect(a.writes).toEqual(["merge 6 fast-forward"]);
  });

  it("refuses two flags even with pr.mergeOption", async () => {
    const a = fakeApi([pullRequest({ id: "6" })]);
    const r = await cli(["pr", "merge", "6", "--ff", "--squash"], {
      api: a,
      config: { pr: { mergeOption: "squash" } },
    });
    expect(r.code).toBe(2);
    expect(a.writes).toEqual([]);
    expect(r.apiOptions).toEqual([]);
  });

  it("explains a merge that needs a person", async () => {
    const a = fakeApi([pullRequest({ id: "6" })], {
      merge: async () => {
        throw Object.assign(new Error("conflicts"), { name: "ManualMergeRequiredException" });
      },
    });
    const r = await cli(["pr", "merge", "6", "--ff"], { api: a });
    expect(r.code).toBe(1);
    expect(r.err).toContain("cannot be merged automatically");
  });
});

describe("pr close", () => {
  it("closes without merging", async () => {
    const a = fakeApi([pullRequest({ id: "6" })]);
    const r = await cli(["pr", "close", "6"], { api: a });
    expect(r.code).toBe(0);
    expect(r.out.split("\n")[0]).toBe("Closed #6 A pull request");
    expect(a.writes).toEqual(["close 6"]);
    const j = await cli(["pr", "close", "6", "--json"], { api: a });
    expect(json(j.out)).toMatchObject({ id: "6", status: "CLOSED" });
  });
});

describe("pr reopen", () => {
  const closedPr = pullRequest({ id: "6", status: "CLOSED", title: "Fix it" });

  it("opens a new PR from the closed one's branches", async () => {
    const api = fakeApi([closedPr]);
    const r = await cli(["pr", "reopen", "6"], { api });
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toEqual([
      "Opened #42 Fix it from the branches of #6 (CodeCommit cannot reopen a closed pull request)",
      expect.stringContaining("/pull-requests/42/details"),
    ]);
    expect(api.created).toHaveLength(1);
    const j = await cli(["pr", "reopen", "6", "--json"], { api: fakeApi([closedPr]) });
    expect(json(j.out)).toMatchObject({ reopenedFrom: "6", id: "42", status: "OPEN" });
  });

  it("exits 1 and points at an open PR from the same branches", async () => {
    const api = fakeApi([closedPr, pullRequest({ id: "7", title: "Again" })]);
    const r = await cli(["pr", "reopen", "6"], { api });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toContain("A pull request from topic into main is already open: #7 Again");
    expect(r.err).toContain("/pull-requests/7/details");
    const j = await cli(["pr", "reopen", "6", "--json"], { api });
    expect(j.code).toBe(1);
    expect(json(j.out)).toMatchObject({ existing: true, id: "7" });
    expect(api.created).toEqual([]);
  });

  describe("drafts and the read mark of the closed PR (#131)", () => {
    const OLD = "ap-northeast-1/123456789012/6";
    const NEW = "ap-northeast-1/123456789012/42";
    const closedAt = new Date("2026-11-02T00:00:00Z");
    const openedAt = new Date("2026-12-01T10:00:00Z");
    const tip = { beforeCommitId: "d1", afterCommitId: "s1" };
    const drafts = () =>
      JSON.parse(
        JSON.stringify([
          newDraft("Looks good.", { kind: "general" }, tip),
          newDraft(
            "Agreed",
            { kind: "reply", inReplyTo: "k1", replyTo: { author: "bob", excerpt: "Rename?" } },
            tip,
          ),
        ]),
      );
    const reopening = (more: PullRequest[] = []) => {
      const a = fakeApi([closedPr, ...more]);
      const create = a.createPullRequest;
      return fakeApi([closedPr, ...more], {
        createPullRequest: async (input) => ({
          ...(await create(input)),
          lastActivityDate: openedAt,
        }),
      });
    };

    it("moves the drafts to the new PR and says so", async () => {
      const state = fakeState();
      state.draftLists.set(OLD, drafts());
      const r = await cli(["pr", "reopen", "6"], { api: reopening(), state });
      expect(r.code).toBe(0);
      expect(state.draftLists.has(OLD)).toBe(false);
      expect(state.draftLists.get(NEW)).toHaveLength(2);
      expect(r.err).toBe(
        "lazycc: Moved 2 drafts from #6 to #42. 1 reply to a comment on #6 is now a general comment quoting it.",
      );
      const j = await cli(["pr", "reopen", "6", "--json"], {
        api: reopening(),
        state: fakeState(),
      });
      expect(j.err).toBe("");
    });

    it("marks the new PR read when the closed one was, and drops the old mark", async () => {
      const state = fakeState();
      state.seenAt.set(OLD, closedAt);
      await cli(["pr", "reopen", "6"], { api: reopening(), state });
      expect([...state.seenAt]).toEqual([[NEW, openedAt]]);
    });

    it("leaves the new PR unread when the closed one had unread activity", async () => {
      const state = fakeState();
      const earlier = new Date("2026-11-01T12:00:00Z");
      state.seenAt.set(OLD, earlier);
      await cli(["pr", "reopen", "6"], { api: reopening(), state });
      expect([...state.seenAt]).toEqual([[NEW, earlier]]);
    });

    it("marks nothing when the closed PR was never read", async () => {
      const state = fakeState();
      await cli(["pr", "reopen", "6"], { api: reopening(), state });
      expect(state.seenAt.size).toBe(0);
    });

    it("moves the drafts to the PR already open from the branches, and not the read mark", async () => {
      const state = fakeState();
      state.draftLists.set(OLD, drafts());
      state.seenAt.set(OLD, closedAt);
      const r = await cli(["pr", "reopen", "6"], {
        api: reopening([pullRequest({ id: "7", title: "Again" })]),
        state,
      });
      expect(r.code).toBe(1);
      expect(state.draftLists.has(OLD)).toBe(false);
      expect(state.draftLists.get("ap-northeast-1/123456789012/7")).toHaveLength(2);
      expect(r.err).toContain("lazycc: Moved 2 drafts from #6 to #7.");
      expect([...state.seenAt]).toEqual([[OLD, closedAt]]);
    });

    it("still reopens, and says the drafts stayed, when they cannot be moved", async () => {
      const state = fakeState();
      state.draftLists.set(OLD, drafts());
      state.drafts.update = async () => {
        throw new Error("EACCES: permission denied");
      };
      const r = await cli(["pr", "reopen", "6"], { api: reopening(), state });
      expect(r.code).toBe(0);
      expect(r.err).toBe(
        "lazycc: The drafts of #6 were not moved to #42: EACCES: permission denied",
      );
    });
  });

  it("needs an id", async () => {
    const r = await cli(["pr", "reopen"], { api: fakeApi([closedPr]) });
    expect(r).toMatchObject({ code: 2 });
    expect(r.err).toContain("pr reopen needs a pull request id");
  });

  it("refuses an open PR with exit 1", async () => {
    const r = await cli(["pr", "reopen", "1"], { api: fakeApi([pullRequest()]) });
    expect(r).toMatchObject({ code: 1, err: "lazycc: #1 is already open." });
  });
});

const editApi = () => fakeApi([pullRequest({ id: "6", title: "Old", description: "Body" })]);

describe("pr edit", () => {
  it("updates the title and prints the PR", async () => {
    const a = editApi();
    const r = await cli(["pr", "edit", "6", "-t", "New \x1b[2Jtitle"], { api: a });
    expect(r.code).toBe(0);
    expect(a.writes).toEqual(["title 6 New \x1b[2Jtitle"]);
    expect(r.out.split("\n")[0]).toBe("Updated the title of #6 New ^[[2Jtitle");
    expect(r.out).toContain("/pull-requests/6/details");
  });

  it("names both fields, and prints JSON", async () => {
    const r = await cli(["pr", "edit", "6", "-t", "T", "-b", "B", "--json"], { api: editApi() });
    expect(r.code).toBe(0);
    expect(json(r.out)).toMatchObject({ id: "6", title: "T", description: "B" });
    const t = await cli(["pr", "edit", "6", "-t", "T", "-b", "B"], { api: editApi() });
    expect(t.out.split("\n")[0]).toBe("Updated the title and description of #6 T");
  });

  it("opens the editor on a terminal", async () => {
    const a = editApi();
    const r = await cli(["pr", "edit", "6"], {
      api: a,
      interactive: true,
      edit: async (text) => text.replace("Body", "Better body"),
    });
    expect(r.code).toBe(0);
    expect(a.writes).toEqual(["description 6 Better body"]);
  });

  it("says so and exits 0 when nothing changed", async () => {
    const a = editApi();
    const r = await cli(["pr", "edit", "6", "-t", "Old"], { api: a });
    expect(r).toMatchObject({ code: 0, err: "No changes to #6 Old" });
    expect(a.writes).toEqual([]);
  });

  it("exits 2 without a terminal or a flag", async () => {
    const r = await cli(["pr", "edit", "6"], { api: editApi() });
    expect(r.code).toBe(2);
    expect(r.err).toContain("Not a terminal: pass --title, --body or --body-file");
  });
});

describe("writes to a PR that is no longer open", () => {
  it.each([
    [["pr", "approve", "6"]],
    [["pr", "merge", "6", "--ff"]],
    [["pr", "close", "6"]],
    [["pr", "edit", "6", "-t", "x"]],
  ])("%j refuses a merged PR without calling AWS", async (args) => {
    const a = fakeApi([pullRequest({ id: "6", status: "CLOSED", isMerged: true })]);
    const r = await cli(args, { api: a });
    expect(r).toMatchObject({ code: 1, err: "lazycc: #6 is already merged." });
    expect(a.writes).toEqual([]);
  });

  it("names a closed PR as closed", async () => {
    const a = fakeApi([pullRequest({ id: "6", status: "CLOSED" })]);
    const r = await cli(["pr", "close", "6"], { api: a });
    expect(r.err).toBe("lazycc: #6 is already closed.");
  });

  it("still takes a comment, as the console does", async () => {
    const a = fakeApi([pullRequest({ id: "6", status: "CLOSED", isMerged: true })]);
    expect((await cli(["pr", "comment", "6", "-b", "x"], { api: a })).code).toBe(0);
    expect(a.writes).toEqual(["comment 6 x"]);
  });
});

const twoOpen = () =>
  fakeApi([pullRequest({ id: "5", destinationBranch: "release" }), pullRequest({ id: "3" })]);

describe("several open PRs from the current branch and no id", () => {
  it.each([
    [["pr", "comment", "-b", "x"]],
    [["pr", "approve"]],
    [["pr", "merge", "--ff"]],
    [["pr", "close"]],
    [["pr", "view"]],
    [["pr", "status"]],
  ])("%j refuses, lists the candidates and writes nothing", async (args) => {
    const a = twoOpen();
    const r = await cli(args, { api: a });
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err.split("\n")[0]).toBe(
      "lazycc: Several open pull requests from topic in demo: #5 (into release), #3 (into main). Pass a pull request id.",
    );
    expect(a.writes).toEqual([]);
  });

  it("lists the candidates as JSON with --json", async () => {
    const a = twoOpen();
    const r = await cli(["pr", "merge", "--ff", "--json"], { api: a });
    expect(r.code).toBe(2);
    expect(json(r.out)).toMatchObject({
      ambiguous: true,
      pullRequests: [
        { id: "5", sourceBranch: "topic", destinationBranch: "release" },
        { id: "3", sourceBranch: "topic", destinationBranch: "main" },
      ],
    });
    expect(json(r.out).pullRequests[0].url).toContain("/pull-requests/5/details");
    expect(r.err).toContain("Several open pull requests from topic in demo");
    expect(a.writes).toEqual([]);
  });

  it("acts on the PR whose id is given", async () => {
    const a = twoOpen();
    expect((await cli(["pr", "merge", "3", "--ff"], { api: a })).code).toBe(0);
    expect(a.writes).toEqual(["merge 3 fast-forward"]);
  });
});

describe("completion", () => {
  it("prints a script for each shell without touching config or AWS", async () => {
    for (const shell of ["bash", "zsh", "fish"]) {
      const r = await cli(["completion", shell], { config: new Error("not read") });
      expect(r.code).toBe(0);
      expect(r.out).toContain("lazycc");
      expect(r.apiOptions).toEqual([]);
    }
    const bash = (await cli(["completion", "bash"])).out;
    expect(bash).toContain('"pr merge") flags="');
    expect(bash).toContain("status");
    expect(bash).not.toMatch(/\bhome\b/);
  });

  it("completes the flags every command takes, and ends without a blank line", async () => {
    const bash = (await cli(["completion", "bash"])).out;
    expect(bash).toMatch(/"pr view"\) flags="[^"]*--profile/);
    expect(bash).toMatch(/"pr view"\) flags="[^"]*--region/);
    expect(bash.endsWith("\n")).toBe(false);
  });

  it.each([[["completion"]], [["completion", "tcsh"]]])("exits 2 for %j", async (args) => {
    const r = await cli(args);
    expect(r.code).toBe(2);
    expect(r.err).toContain("completion needs a shell: bash, zsh, fish");
  });
});

const browseApi = () =>
  fakeApi([], {
    getFolder: async (_repo, _ref, path) =>
      path === ""
        ? [
            { name: "src", path: "src", type: "folder" },
            { name: "README.md", path: "README.md", type: "file" },
            { name: "link", path: "link", type: "symlink" },
            { name: "vendor", path: "vendor", type: "submodule" },
          ]
        : undefined,
    getFile: async (repo, ref, path) =>
      path === "README.md"
        ? Buffer.from(`# ${repo}@${ref}\n`)
        : path === "logo.png"
          ? Buffer.from([0])
          : undefined,
  });

describe("browse", () => {
  it("lists the root of the default branch, like ls -F", async () => {
    const r = await cli(["browse"], { api: browseApi() });
    expect(r).toMatchObject({ code: 0, out: "src/\nREADME.md\nlink@\nvendor (submodule)" });
  });

  it("prints a file as it is, from another repository and ref", async () => {
    const r = await cli(["browse", "other", "--ref", "dev", "--path", "README.md"], {
      api: browseApi(),
    });
    expect(r).toMatchObject({ code: 0, out: "# other@dev" });
  });

  it("prints JSON for a folder and a file", async () => {
    const f = json((await cli(["browse", "--json"], { api: browseApi() })).out);
    expect(f).toMatchObject({ repository: "demo", ref: "main", path: "", type: "folder" });
    expect(f.entries[0]).toEqual({ name: "src", path: "src", type: "folder" });
    expect(f.url).toContain("/browse/refs/heads/main/--/?region=ap-northeast-1");
    const r = await cli(["browse", "--path", "README.md", "--json"], { api: browseApi() });
    expect(json(r.out)).toMatchObject({
      type: "file",
      path: "README.md",
      size: 12,
      binary: false,
      content: "# demo@main\n",
    });
  });

  it("refuses to print a binary file, except as JSON metadata", async () => {
    const r = await cli(["browse", "--path", "logo.png"], { api: browseApi() });
    expect(r.code).toBe(1);
    expect(r.err).toContain("logo.png is a binary file (1 bytes), not shown.");
    const j = await cli(["browse", "--path", "logo.png", "--json"], { api: browseApi() });
    expect(json(j.out)).toMatchObject({ binary: true, content: null });
  });

  it("points at clone for a file over the API's limit", async () => {
    const api = fakeApi([], {
      getFile: async () => {
        throw Object.assign(new Error("big"), { name: "FileTooLargeException" });
      },
    });
    const r = await cli(["browse", "--path", "big.bin"], { api });
    expect(r.code).toBe(1);
    expect(r.err).toContain("big.bin is too large for the CodeCommit API. Run `lazycc clone demo`");
    const j = await cli(["browse", "--path", "big.bin", "--json"], { api });
    expect(json(j.out)).toMatchObject({ tooLarge: true, content: null });
  });

  it("opens the browse screen on a terminal at the asked place", async () => {
    const r = await cli(["browse", "--ref", "dev", "--path", "src/"], {
      api: browseApi(),
      interactive: true,
    });
    expect(r).toMatchObject({ code: 0, out: "" });
    const [top] = r.tops;
    expect(top).toMatchObject({ start: "browse", repository: "demo", browsePath: "src/" });
    expect((await top?.views.browse("demo"))?.startRef).toBe("dev");
    // --ref only applies to the repository browse starts on.
    expect((await top?.views.browse("other"))?.startRef).not.toBe("dev");
  });

  it("opens the repository picker for browse outside a clone", async () => {
    const r = await cli(["browse"], {
      api: browseApi(),
      interactive: true,
      git: { topLevel: async () => null },
    });
    expect(r.code).toBe(0);
    expect(r.tops[0]?.start).toBe("browse");
    expect(r.tops[0]).not.toHaveProperty("repository");
    expect(r.tops[0]).not.toHaveProperty("cloneRepository");
  });

  it("takes the repository from --repo alone", async () => {
    const r = await cli(["browse", "-R", "other", "--path", "README.md"], { api: browseApi() });
    expect(r).toMatchObject({ code: 0, out: "# other@main" });
  });

  it("drops only the file's final line break", async () => {
    const api = fakeApi([], {
      getFolder: async () => undefined,
      getFile: async () => Buffer.from("a\nb\n"),
    });
    expect((await cli(["browse", "--path", "f.txt"], { api })).out).toBe("a\nb");
  });

  it("points at the console for a file it does not print", async () => {
    const r = await cli(["browse", "--path", "logo.png"], { api: browseApi() });
    expect(r.err.split("\n")[1]).toContain("/browse/refs/heads/main/--/logo.png");
  });

  it("keeps the profile for the advice when the browse screen fails", async () => {
    const r = await cli(["browse", "--profile", "dev"], {
      api: browseApi(),
      interactive: true,
      onTop: async () => {
        throw Object.assign(new Error("expired"), { name: "ExpiredTokenException" });
      },
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("aws sso login --profile dev");
  });

  it("rejects --repo next to a repository argument", async () => {
    const r = await cli(["browse", "a", "-R", "b"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Pass the repository once");
  });
});

describe("clone", () => {
  it("clones by repository name, passing a directory and git flags through", async () => {
    const cloned: unknown[] = [];
    const r = await cli(["clone", "other", "dir", "--", "--depth", "1"], {
      git: { clone: async (url, args) => void cloned.push([url, args]) },
    });
    expect(r.code).toBe(0);
    expect(cloned).toEqual([
      ["https://git-codecommit.us-west-2.amazonaws.com/v1/repos/other", ["dir", "--depth", "1"]],
    ]);
    expect(r.apiOptions).toEqual([{ concurrency: 8 }]);
  });

  it("builds a git-remote-codecommit URL from the flags and prints JSON", async () => {
    const r = await cli([
      "clone",
      "other",
      "--protocol",
      "grc",
      "--profile",
      "dev",
      "--region",
      "eu-west-1",
      "--json",
    ]);
    expect(json(r.out)).toEqual({ repository: "other", url: "codecommit::eu-west-1://dev@other" });
  });

  it("passes no git flags when there is no --", async () => {
    const cloned: unknown[] = [];
    await cli(["clone", "other"], {
      git: { clone: async (url, args) => void cloned.push([url, args]) },
    });
    expect(cloned).toEqual([["https://git-codecommit.us-west-2.amazonaws.com/v1/repos/other", []]]);
  });

  it("needs a repository name and rejects --repo", async () => {
    expect((await cli(["clone"])).err).toContain("clone needs a repository name");
    expect((await cli(["clone", "a", "-R", "b"])).err).toContain("Unknown option '-R'");
  });

  it("reports a failed clone", async () => {
    const r = await cli(["clone", "other"], {
      git: {
        clone: async () => {
          throw new GitError(["clone"], "", 128);
        },
      },
    });
    expect(r).toMatchObject({ code: 1, err: "lazycc: git clone failed" });
  });
});

describe("the review screen on a terminal", () => {
  it("opens pr view on the PR, with git inside the clone", async () => {
    const api = fakeApi([pullRequest({ id: "3" })]);
    const r = await cli(["pr", "view"], { api, interactive: true });
    expect(r).toMatchObject({ code: 0, out: "" });
    expect(r.reviews).toEqual([
      {
        repository: "demo",
        start: { pullRequestId: "3" },
        region: "ap-northeast-1",
        markSeen: expect.any(Function),
        drafts: { load: expect.any(Function), save: expect.any(Function) },
        checks: expect.any(Function),
        git: expect.anything(),
      },
    ]);
  });

  it("keeps the review screen's comment drafts in the state, per region and PR", async () => {
    const state = fakeState();
    const r = await cli(["pr", "view", "3"], {
      interactive: true,
      state,
      api: fakeApi([pullRequest({ id: "3" })]),
    });
    await r.reviews[0]?.drafts?.save("3", []);
    expect(await r.reviews[0]?.drafts?.load("3")).toEqual({ drafts: [], hidden: 0 });
    const b = await cli(["branch"], { interactive: true, state });
    expect(b.tops[0]?.drafts).toBeDefined();
  });

  it("opens the PR list for a bare pr list, without git outside a clone", async () => {
    const r = await cli(["pr", "list", "-R", "demo", "--profile", "p"], {
      interactive: true,
      git: { topLevel: async () => null },
    });
    expect(r.reviews).toEqual([
      {
        repository: "demo",
        start: null,
        region: "us-west-2",
        profile: "p",
        markSeen: expect.any(Function),
        drafts: { load: expect.any(Function), save: expect.any(Function) },
        checks: expect.any(Function),
      },
    ]);
  });

  it.each([
    [["pr", "view", "3", "--json"]],
    [["pr", "list", "--state", "open"]],
    [["pr", "list", "-L", "5"]],
    [["pr", "list", "--json"]],
  ])("prints text for %j", async (args) => {
    const api = fakeApi([pullRequest({ id: "3" })]);
    const r = await cli(args, { api, interactive: true });
    expect(r.reviews).toEqual([]);
    expect(r.out).not.toBe("");
  });
});

const branchApi = () => fakeApi([pullRequest({ id: "3", title: "Topic \x1b[31mwork" })]);

describe("branch", () => {
  const git = {
    remoteBranches: async () => [
      { name: "main", tip: "m1", date: new Date("2026-11-01T00:00:00Z"), author: "alice" },
      { name: "topic", tip: "s1", date: new Date("2026-11-03T00:00:00Z"), author: "bob" },
    ],
    aheadBehind: async () => ({ ahead: 2, behind: 0 }),
  };

  it("prints the table", async () => {
    const r = await cli(["branch"], { api: branchApi(), git });
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toEqual([
      "* main   -          2026-11-01T00:00:00Z alice",
      "  topic  PR  ↑2 ↓0  2026-11-03T00:00:00Z bob    #3 Topic ^[[31mwork  ✗ 1/2 rules",
    ]);
  });

  it("prints JSON", async () => {
    const r = await cli(["branch", "--json"], { api: branchApi(), git });
    expect(json(r.out)).toMatchObject({
      repository: "demo",
      defaultBranch: "main",
      branches: [
        { name: "main", default: true, state: "none", pullRequest: null, ahead: null },
        {
          name: "topic",
          state: "open",
          pullRequest: { id: "3" },
          ahead: 2,
          behind: 0,
          lastCommit: { date: "2026-11-03T00:00:00Z", author: "bob" },
        },
      ],
    });
  });

  it("opens the branch screen on a terminal, creating PRs through pr create", async () => {
    const outcomes: unknown[] = [];
    const r = await cli(["branch"], {
      api: branchApi(),
      git,
      interactive: true,
      onTop: async (request) => {
        const view = request.views.branches("demo");
        outcomes.push(await view.createPullRequest("feature"));
        outcomes.push(await view.createPullRequest("topic"));
        outcomes.push(await view.createPullRequest("main"));
      },
    });
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
    expect(r.tops[0]).toMatchObject({
      start: "branches",
      repository: "demo",
      region: "ap-northeast-1",
      git: expect.anything(),
    });
    expect(r.tops[0]?.views.branches("demo").actions.repository).toBe("demo");
    expect(outcomes).toEqual([
      { pullRequestId: "42" },
      { pullRequestId: "3" },
      { message: expect.stringContaining("is the base branch") },
    ]);
  });

  it("creates from the branch screen with the editor, asking before a push", async () => {
    const edits: string[] = [];
    let outcome: unknown;
    const r = await cli(["branch"], {
      api: branchApi(),
      git: { ...git, unpushedCount: async () => 1 },
      interactive: true,
      edit: async (text) => {
        edits.push(text);
        return text;
      },
      onTop: async (request) => {
        outcome = await request.views.branches("demo").createPullRequest("topic2");
      },
    });
    expect(edits).toHaveLength(1);
    expect(r.confirms).toEqual(["topic2 has 1 commit(s) not on origin. Push it to origin?"]);
    expect(outcome).toEqual({ pullRequestId: expect.any(String) });
  });

  it("switches branches only in the clone's repository", async () => {
    const r = await cli(["branch"], { api: branchApi(), git, interactive: true });
    expect(r.tops[0]?.views.branches("demo").actions.switchBranch).toBeDefined();
    expect(r.tops[0]?.views.branches("other").actions.switchBranch).toBeUndefined();
  });

  it("explains AWS errors from a create", async () => {
    const failing = fakeApi([], {
      createPullRequest: async () => {
        throw Object.assign(new Error("expired"), { name: "ExpiredTokenException" });
      },
    });
    let outcome: unknown;
    await cli(["branch", "-R", "demo", "--profile", "dev"], {
      api: failing,
      interactive: true,
      git: { topLevel: async () => null },
      onTop: async (request) => {
        outcome = await request.views.branches("demo").createPullRequest("feature");
      },
    });
    expect(outcome).toEqual({ message: expect.stringContaining("aws sso login --profile dev") });
  });
});

function deleting(prs = [pullRequest({ id: "3", sourceBranch: "topic" })], tips = ["r0ffee"]) {
  const deleted: string[] = [];
  let read = 0;
  const api = fakeApi(prs, {
    branchCommit: async (_repo, branch) =>
      branch === "missing" ? undefined : tips[Math.min(read++, tips.length - 1)],
    deleteBranch: async (repo, branch) => void deleted.push(`${repo}/${branch}`),
  });
  return { api, deleted };
}

describe("branch delete", () => {
  it("deletes on CodeCommit after asking, and drops origin/<name>", async () => {
    const { api, deleted } = deleting();
    const dropped: string[] = [];
    const r = await cli(["branch", "delete", "old"], {
      api,
      interactive: true,
      git: { dropRemoteBranch: async (b) => void dropped.push(b) },
    });
    expect(r.code).toBe(0);
    expect(r.confirms).toEqual(["Delete old (r0ffee) on CodeCommit?"]);
    expect(r.out).toBe("Deleted old (r0ffee) on CodeCommit.");
    expect(deleted).toEqual(["demo/old"]);
    expect(dropped).toEqual(["old"]);
  });

  it("deletes with --yes without asking, and prints JSON", async () => {
    const { api, deleted } = deleting();
    const r = await cli(["branch", "delete", "old", "--yes", "--json"], { api });
    expect(r.confirms).toEqual([]);
    expect(json(r.out)).toEqual({
      repository: "demo",
      branch: "old",
      commit: "r0ffee",
      deleted: true,
    });
    expect(deleted).toEqual(["demo/old"]);
  });

  it.each([
    ["main", "main is the default branch."],
    ["topic", "topic has an open pull request (#3)."],
    ["missing", "demo has no branch named missing."],
    [
      "issues",
      "issues holds this repository's issues (ADR 0011). Delete it with git push origin --delete issues if you mean to drop them.",
    ],
  ])("refuses %s before asking", async (name, message) => {
    const { api, deleted } = deleting();
    const r = await cli(["branch", "delete", name], { api, interactive: true });
    expect(r).toMatchObject({ code: 1, err: `lazycc: ${message}`, confirms: [] });
    expect(deleted).toEqual([]);
  });

  it("keeps a branch a PR was opened from while the question was open", async () => {
    // The tip is read a second time after the answer; the PR exists from then on.
    let tipReads = 0;
    const deleted: string[] = [];
    const api = fakeApi([], {
      branchCommit: async () => (tipReads++, "r0ffee"),
      listPullRequestIds: async () => (tipReads > 1 ? ["9"] : []),
      getPullRequests: async (ids) => ids.map((id) => pullRequest({ id, sourceBranch: "old" })),
      deleteBranch: async (_r, b) => void deleted.push(b),
    });
    const r = await cli(["branch", "delete", "old"], { api, interactive: true });
    expect(r).toMatchObject({ code: 1, err: "lazycc: old has an open pull request (#9)." });
    expect(r.confirms).toHaveLength(1);
    expect(deleted).toEqual([]);
  });

  it("keeps a branch that moved while the question was open, or when declined", async () => {
    const moved = deleting(undefined, ["r0ffee", "beef000"]);
    const r = await cli(["branch", "delete", "old"], { api: moved.api, interactive: true });
    expect(r).toMatchObject({
      code: 1,
      err: "lazycc: old has moved since the question (now beef000). Run it again.",
    });
    const gone = deleting(undefined, ["r0ffee", undefined as unknown as string]);
    const g = await cli(["branch", "delete", "old"], { api: gone.api, interactive: true });
    expect(g.err).toBe("lazycc: old no longer exists on CodeCommit.");
    const declined = deleting();
    const d = await cli(["branch", "delete", "old"], {
      api: declined.api,
      interactive: true,
      confirm: false,
    });
    expect(d).toMatchObject({ code: 1, err: "lazycc: Aborted: the branch was not deleted." });
    expect([...moved.deleted, ...gone.deleted, ...declined.deleted]).toEqual([]);
  });

  it.each([
    [["branch", "delete"], "branch delete needs a branch name"],
    [["branch", "delete", "old"], "Not a terminal: pass --yes to delete without confirming"],
    [["branch", "delete", "a", "b", "--yes"], "Unexpected argument: b"],
  ])("exits 2 for %j without calling AWS", async (args, message) => {
    const r = await cli(args);
    expect(r.code).toBe(2);
    expect(r.err).toContain(message);
    expect(r.apiOptions).toEqual([]);
  });

  it("prints its usage with --help", async () => {
    const r = await cli(["branch", "delete", "--help"]);
    expect(r.out).toContain("lazycc branch delete <name> [--yes]");
    expect(r.out).not.toContain("  lazycc branch\n");
  });
});

describe("branch rules column", () => {
  it.each([
    [{ approved: true, overridden: true, satisfied: [], notSatisfied: [] }, "rules overridden"],
    [{ approved: true, overridden: false, satisfied: ["a"], notSatisfied: [] }, "✓ 1/1 rules"],
  ])("summarizes %j", async (rules, text) => {
    const api = fakeApi([pullRequest({ id: "3" })], { evaluateApprovalRules: async () => rules });
    const r = await cli(["branch", "-R", "demo"], { api, git: { topLevel: async () => null } });
    expect(r.out).toContain(text);
  });

  it("leaves it empty without rules", async () => {
    const api = fakeApi([pullRequest({ id: "3" })], {
      evaluateApprovalRules: async () => ({
        approved: true,
        overridden: false,
        satisfied: [],
        notSatisfied: [],
      }),
    });
    const r = await cli(["branch", "-R", "demo"], { api, git: { topLevel: async () => null } });
    expect(r.out).not.toContain("rules");
  });
});

describe("status", () => {
  const ME = "arn:aws:iam::123456789012:user/me";
  const prs = [
    pullRequest({ id: "1", repository: "demo", title: "Review me" }),
    pullRequest({ id: "2", repository: "demo", title: "Mine", authorArn: ME }),
    pullRequest({ id: "3", repository: "infra", title: "Elsewhere" }),
    pullRequest({ id: "4", repository: "demo", title: "Approved" }),
  ];
  const api = () =>
    fakeApi(prs, {
      approvers: async (pr) => (pr.id === "4" ? [ME] : []),
    });

  it("lists the clone's repository by default, without the PRs I approved", async () => {
    const state = fakeState();
    const r = await cli(["status"], { api: api(), state });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Awaiting your approval (1)");
    expect(r.out).toMatch(/● {2}demo {2}#1 {2}Review me {2}alice/);
    expect(r.out).toContain("Your pull requests (1)");
    expect(r.out).toMatch(/#2 {2}Mine {2}✗ 1\/2 rules {2}no conflicts/);
    expect(r.out).not.toContain("Approved");
    expect(r.out).not.toContain("Elsewhere");
    expect([...state.identities.values()]).toEqual([ME]);
    expect([...state.identities.keys()][0]).toMatch(/^cred:/);
    expect(state.sections.get("home")).toMatchObject({ items: expect.any(Array) });
  });

  it("uses the config's repos outside a clone and prints JSON", async () => {
    const r = await cli(["status", "--json"], {
      api: api(),
      config: { repos: ["demo", "infra"] },
      git: { topLevel: async () => null },
    });
    expect(r.code).toBe(0);
    const out = json(r.out);
    expect(out.me).toBe(ME);
    expect(out.repositories).toEqual(["demo", "infra"]);
    expect(out.awaiting.map((p: { id: string }) => p.id).toSorted()).toEqual(["1", "3"]);
    expect(out.awaiting[0]).toMatchObject({ unread: true, approvedBy: [] });
    expect(out.mine).toEqual([
      expect.objectContaining({
        id: "2",
        unread: true,
        mergeable: true,
        approvalRules: expect.objectContaining({ notSatisfied: ["two"] }),
      }),
    ]);
    expect(out.errors).toEqual([]);
  });

  it("lists each PR once when the config names a repository twice", async () => {
    const r = await cli(["status", "--json"], {
      api: api(),
      config: { repos: ["demo", "demo"] },
      git: { topLevel: async () => null },
    });
    expect(r.code).toBe(0);
    const out = json(r.out);
    expect(out.repositories).toEqual(["demo"]);
    expect(out.awaiting.map((p: { id: string }) => p.id)).toEqual(["1"]);
    expect(out.mine.map((p: { id: string }) => p.id)).toEqual(["2"]);
  });

  it("asks for repositories outside a clone without config", async () => {
    const r = await cli(["status"], {
      git: { topLevel: async () => null },
      env: { XDG_CONFIG_HOME: "/cfg" },
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain('Add "repos" to /cfg/lazycc/config.json');
  });

  it("reports a repository it cannot read and exits 1, keeping the rest", async () => {
    const failing = fakeApi(prs, {
      listPullRequestIds: async (repo) => {
        if (repo === "gone")
          throw Object.assign(new Error("denied for codecommit:ListPullRequests"), {
            name: "AccessDeniedException",
          });
        return ["1"];
      },
    });
    const r = await cli(["status"], { api: failing, config: { repos: ["demo", "gone"] } });
    expect(r.code).toBe(1);
    expect(r.out).toContain("#1");
    expect(r.err).toContain("lazycc: gone: Access denied: denied for codecommit:ListPullRequests");
  });

  it("looks up the config's repos in the config's region even inside a clone", async () => {
    const r = await cli(["status"], {
      api: api(),
      config: { repos: ["infra"], region: "eu-west-1" },
    });
    expect(r.apiOptions).toEqual([{ region: "eu-west-1", concurrency: 8 }]);
    expect(r.out).toContain("Elsewhere");
  });

  it("prints none for empty sections and reports missing details", async () => {
    const r = await cli(["status", "-R", "demo"], {
      api: fakeApi([prs[1] as never], {
        evaluateApprovalRules: async () => {
          throw new Error("x");
        },
      }),
    });
    expect(r.out).toContain("Awaiting your approval (0)\n  none");
    expect(r.out).toMatch(/rules \? {2}conflicts \?/);
    expect(r.err).toContain("lazycc: demo #2: could not load approvals or rules: x");
    expect(r.code).toBe(1);
  });

  it("keeps going when the cache cannot be written", async () => {
    const state = fakeState();
    const broken = {
      ...state,
      cache: {
        ...state.cache,
        set: async () => {
          throw new Error("EROFS");
        },
      },
    };
    expect((await cli(["status"], { api: api(), state: broken })).code).toBe(0);
  });
});

describe("terminal safety", () => {
  // Any C0 or C1 control but \n and \t: what a terminal would act on.
  // oxlint-disable-next-line no-control-regex -- finding them is the point
  const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
  const hostile = "x\x1b]52;c;aGk=\x07\u009b2Jy";

  it("keeps other people's text from reaching the terminal as escape sequences", async () => {
    const api = fakeApi([
      pullRequest({ id: "3", title: hostile, sourceBranch: hostile, destinationBranch: hostile }),
    ]);
    for (const args of [
      ["pr", "view"],
      ["pr", "view", "3"],
      ["pr", "list"],
      ["pr", "status"],
    ]) {
      const r = await cli(args, { api });
      expect(r.out + r.err, args.join(" ")).not.toMatch(CONTROL);
    }
    const git = { commits: async () => [{ subject: hostile, body: hostile }] };
    const plan = await cli(["pr", "create", "--fill", "--dry-run"], { git });
    expect(plan.out + plan.err).not.toMatch(CONTROL);
    // Git forbids C0 in ref names but not C1, so a local branch can hold CSI.
    const push = await cli(["pr", "create", "--fill"], {
      interactive: true,
      git: { currentBranch: async () => "a\u009b2Jb", unpushedCount: async () => null },
    });
    expect(push.confirms).toEqual(["a^[[2Jb is not on origin. Push it to origin?"]);
  });

  it("makes error messages printable too", async () => {
    const git = {
      commits: async () => {
        throw new GitError(["log"], `fatal: bad revision '${hostile}'`, 128);
      },
    };
    const r = await cli(["pr", "create", "--fill"], { git });
    expect(r.code).toBe(1);
    expect(r.err).not.toMatch(CONTROL);
    expect(r.err).toContain("x^[]52;c;aGk=^G^[[2Jy");
  });

  it("escapes C1 controls in JSON, which JSON.stringify leaves raw, without changing the data", async () => {
    const api = fakeApi([pullRequest({ id: "3", title: hostile })]);
    const r = await cli(["pr", "view", "3", "--json"], { api });
    expect(r.out).not.toMatch(CONTROL);
    expect(json(r.out).title).toBe(hostile);
  });

  it("escapes DEL in JSON, so the data round-trips instead of becoming ^?", async () => {
    const api = fakeApi([pullRequest({ id: "3", title: "a\x7fb" })]);
    const r = await cli(["pr", "view", "3", "--json"], { api });
    expect(r.out).toContain("a\\u007fb");
    expect(json(r.out).title).toBe("a\x7fb");
  });
});

describe("home", () => {
  const ME = "arn:aws:iam::123456789012:user/me";

  it("opens on the clone's repository on a terminal", async () => {
    const state = fakeState();
    const r = await cli([], { interactive: true, state });
    expect(r.code).toBe(0);
    const [top] = r.tops;
    expect(top).toMatchObject({ start: "home", region: "ap-northeast-1", cloneRepository: "demo" });
    expect(top?.git).toBeDefined();
    const home = await top?.views.home();
    expect(home).toMatchObject({ me: ME, region: "ap-northeast-1", initial: ["demo"] });
    // One STS call however often the home is opened.
    expect(await top?.views.home()).toBe(home);
  });

  it("opens on the picker outside a clone with nothing watched, and takes flags", async () => {
    const r = await cli(["--profile", "p"], {
      interactive: true,
      git: { topLevel: async () => null },
    });
    expect(r.apiOptions).toEqual([{ profile: "p", concurrency: 8 }]);
    expect((await r.tops[0]?.views.home())?.initial).toBeUndefined();
    expect(r.tops[0]).not.toHaveProperty("cloneRepository");
  });

  it("uses the config's repos and -R", async () => {
    const config = { repos: ["a", "b"] };
    const initial = async (args: string[]) =>
      (await (await cli(args, { interactive: true, config })).tops[0]?.views.home())?.initial;
    expect(await initial([])).toEqual(["a", "b"]);
    expect(await initial(["-R", "x"])).toEqual(["x"]);
  });

  it.each([["branch"], ["browse"]])(
    "reads the config's repos in the config's region from lazycc %s in a clone",
    async (command) => {
      const config = { repos: ["a"], region: "us-west-2", profile: "cfg" };
      const r = await cli([command], { interactive: true, config });
      const top = r.tops[0];
      // The branch table and browse stay on the clone's region...
      expect(top).toMatchObject({ region: "ap-northeast-1", cloneRepository: "demo" });
      // ...while home, as from bare lazycc, uses the config's.
      const home = await top?.views.home();
      expect(home).toMatchObject({ region: "us-west-2", initial: ["a"] });
      expect(r.apiOptions).toContainEqual({ region: "us-west-2", profile: "cfg", concurrency: 8 });
      expect(top?.home).toMatchObject({ region: "us-west-2", profile: "cfg" });
    },
  );

  it("keeps drafts of PRs opened from home in another region, under that region", async () => {
    const state = fakeState();
    const config = { repos: ["a"], region: "us-west-2", profile: "cfg" };
    const r = await cli(["branch"], { interactive: true, config, state });
    const draft = newDraft(
      "later",
      { kind: "general" },
      { beforeCommitId: "b", afterCommitId: "a" },
    );
    await r.tops[0]?.home?.drafts?.save("111122223333/5", [draft]);
    expect([...state.draftLists.keys()]).toEqual(["us-west-2/111122223333/5"]);
  });

  it("fails home's drafts, not the process, when home's region cannot be found", async () => {
    const api = fakeApi([], {
      region: async () => {
        throw new Error("no region");
      },
    });
    const config = { repos: ["a"], profile: "cfg" };
    const r = await cli(["branch"], { interactive: true, config, api });
    // Unused, the failure must not be an unhandled rejection.
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(r.tops[0]?.home?.drafts?.load("111122223333/5")).rejects.toThrow("no region");
  });

  it("shares the clone's account with home when the config names the same", async () => {
    const config = { repos: ["a"], region: "ap-northeast-1" };
    const r = await cli(["branch"], { interactive: true, config, env: {} });
    expect(r.tops[0]).not.toHaveProperty("home");
    expect((await r.tops[0]?.views.home())?.region).toBe("ap-northeast-1");
  });

  it("rejects an unknown flag, and home as a command", async () => {
    expect((await cli(["--nope"], { interactive: true })).code).toBe(2);
    expect((await cli(["--nope"])).code).toBe(2);
    expect((await cli(["home"], { interactive: true })).err).toContain("Unknown command: home");
  });

  it("prints the status text for bare lazycc without a terminal (spec: 出力と終了コード)", async () => {
    const r = await cli([], {
      api: fakeApi([pullRequest({ id: "1", repository: "demo", title: "Review me" })]),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Awaiting your approval (1)");
    expect(r.tops).toEqual([]);
  });

  it("prints the whole usage for --help after a bare lazycc's flags", async () => {
    expect(await cli(["-R", "x", "--help"], { interactive: true })).toMatchObject({
      code: 0,
      out: USAGE,
    });
  });

  it("prints the status JSON for bare lazycc --json", async () => {
    const r = await cli(["--json"], { api: fakeApi([]) });
    expect(r.code).toBe(0);
    expect(json(r.out)).toMatchObject({ awaiting: [], mine: [] });
  });

  it("prints the status JSON for bare lazycc --json on a terminal too, opening no TUI", async () => {
    const r = await cli(["--json"], { api: fakeApi([]), interactive: true });
    expect(r.code).toBe(0);
    expect(r.tops).toEqual([]);
    expect(json(r.out)).toMatchObject({ awaiting: [], mine: [] });
  });

  it("prints the same whole usage for a bare lazycc's --help with or without a terminal", async () => {
    for (const interactive of [true, false]) {
      expect(await cli(["-R", "x", "--help"], { interactive })).toMatchObject({
        code: 0,
        out: USAGE,
      });
    }
  });

  it("hands pr.mergeOption to every review screen as the preselected strategy", async () => {
    const config = { pr: { mergeOption: "ff" as const } };
    const api = fakeApi([pullRequest({ id: "3" })]);
    const view = await cli(["pr", "view", "3"], { interactive: true, api, config });
    expect(view.reviews[0]?.mergeStrategy).toBe("fast-forward");
    const branch = await cli(["branch"], { interactive: true, config });
    expect(branch.tops[0]?.mergeStrategy).toBe("fast-forward");
    const home = await cli([], { interactive: true, config: { ...config, repos: ["demo"] } });
    expect(home.tops[0]?.mergeStrategy).toBe("fast-forward");
    const none = await cli(["pr", "view", "3"], { interactive: true, api });
    expect(none.reviews[0]).not.toHaveProperty("mergeStrategy");
  });

  it("marks PRs read from pr view and the branch table", async () => {
    const state = fakeState();
    const r = await cli(["pr", "view", "3"], {
      interactive: true,
      state,
      api: fakeApi([pullRequest({ id: "3" })]),
    });
    const at = new Date("2026-12-01T10:00:00Z");
    r.reviews[0]?.markSeen?.({ id: "3", authorArn: "arn:aws:iam::111122223333:user/a" }, at);
    await state.flush();
    expect([...state.seenAt]).toEqual([["ap-northeast-1/111122223333/3", at]]);
    const b = await cli(["branch"], { interactive: true });
    expect(b.tops[0]?.markSeen).toBeTypeOf("function");
  });

  it("keeps quiet when a read mark cannot be saved", async () => {
    const state = fakeState();
    const broken = {
      ...state,
      seen: {
        ...state.seen,
        mark: async () => {
          throw new Error("EROFS");
        },
      },
    };
    const r = await cli(["pr", "view", "3"], {
      interactive: true,
      state: broken,
      api: fakeApi([pullRequest({ id: "3" })]),
    });
    expect(() => r.reviews[0]?.markSeen?.({ id: "3" }, new Date())).not.toThrow();
  });
});
