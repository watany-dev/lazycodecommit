import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CodeCommitClient,
  CreateBranchCommand,
  CreateCommitCommand,
  CreatePullRequestApprovalRuleCommand,
  CreatePullRequestCommand,
  CreateRepositoryCommand,
  GetBranchCommand,
  GetCommentReactionsCommand,
  GetCommentsForPullRequestCommand,
  GetPullRequestApprovalStatesCommand,
  GetPullRequestCommand,
  type Location,
  MergePullRequestBySquashCommand,
  type PullRequest,
  UpdatePullRequestStatusCommand,
} from "@aws-sdk/client-codecommit";
import { afterEach, beforeEach } from "vitest";
import { startMockServer, USERS } from "../../scripts/realcheck/mock-server.mjs";
import { Tty } from "./tty.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = process.env["E2E_CLI"] ?? join(ROOT, "dist/cli.mjs");
const REGION = "us-east-1";
const ACCOUNT = "123456789012";

/** The two callers a scenario plays: the person at the terminal, and a colleague. */
export const ME = "AKIDMAIN";
export const COLLEAGUE = "AKIDOTHER";
export const arnOf = (key: string) => USERS[key]?.arn ?? "";

const cloneUrl = (repo: string) =>
  `https://git-codecommit.${REGION}.amazonaws.com/v1/repos/${repo}`;

export interface PostedComment {
  readonly id: string;
  readonly content: string;
  readonly author: string;
  readonly created: number;
  readonly inReplyTo?: string;
  readonly location?: Location;
}

export interface OpenOptions {
  readonly cwd?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * One scenario's world: the stand-in CodeCommit (scripts/realcheck/mock-server.mjs,
 * backed by bare git repositories), lazycc's config and state in a temporary
 * directory, and git whose CodeCommit transports reach the stand-in's repositories.
 * Nothing reaches AWS or the user's own configuration.
 */
export class World {
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;
  private readonly clients = new Map<string, CodeCommitClient>();
  private readonly ttys: Tty[] = [];

  private constructor(
    dir: string,
    private readonly server: { url: string; close(): void },
  ) {
    this.dir = dir;
    const git = join(dir, "git");
    // lazycc reads origin's URL, so it stays CodeCommit's; the https transport is
    // swapped for one that serves the stand-in's bare repositories (as realcheck's mock run does).
    const exec = join(dir, "git-exec");
    mkdirSync(exec);
    const real = spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim();
    for (const name of readdirSync(real))
      if (!/^git-remote-https?$/.test(name)) symlinkSync(join(real, name), join(exec, name));
    writeFileSync(
      join(exec, "git-remote-https"),
      `#!/bin/sh\nrepo=\${2##*/}\nexec git remote-ext "$1" "git-%s ${git}/$repo"\n`,
      { mode: 0o755 },
    );
    this.env = {
      PATH: process.env["PATH"],
      HOME: join(dir, "home"),
      TERM: "xterm-256color",
      LANG: "C.UTF-8",
      TZ: "UTC",
      XDG_CONFIG_HOME: join(dir, "config"),
      XDG_STATE_HOME: join(dir, "state"),
      AWS_ACCESS_KEY_ID: ME,
      AWS_SECRET_ACCESS_KEY: "e2e",
      AWS_REGION: REGION,
      AWS_ENDPOINT_URL: server.url,
      AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
      GIT_EXEC_PATH: exec,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "protocol.ext.allow",
      GIT_CONFIG_VALUE_0: "always",
      GIT_AUTHOR_NAME: "e2e",
      GIT_AUTHOR_EMAIL: "e2e@example.invalid",
      GIT_COMMITTER_NAME: "e2e",
      GIT_COMMITTER_EMAIL: "e2e@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
      EDITOR: "true",
    };
    mkdirSync(join(dir, "home"));
    mkdirSync(join(dir, "config", "lazycc"), { recursive: true });
  }

  static async start(): Promise<World> {
    const dir = mkdtempSync(join(tmpdir(), "lazycc-e2e-"));
    const server = await startMockServer(join(dir, "git"));
    return new World(dir, server);
  }

  /** CodeCommit as `key` calls it: for setting up a scenario and checking what lazycc did. */
  api(key = ME): CodeCommitClient {
    let client = this.clients.get(key);
    if (!client) {
      client = new CodeCommitClient({
        region: REGION,
        endpoint: this.server.url,
        credentials: { accessKeyId: key, secretAccessKey: "e2e" },
        maxAttempts: 1,
      });
      this.clients.set(key, client);
    }
    return client;
  }

  config(config: object): void {
    writeFileSync(join(this.dir, "config", "lazycc", "config.json"), JSON.stringify(config));
  }

  /** A repository whose `main` holds the files, in one commit. */
  async repo(name: string, files: Record<string, string>): Promise<void> {
    await this.api().send(new CreateRepositoryCommand({ repositoryName: name }));
    await this.commit(name, "main", files, "initial commit");
  }

  /** Commits the files to the branch, creating it from `from` when it does not exist. */
  async commit(
    repo: string,
    branch: string,
    files: Record<string, string>,
    message: string,
    from = "main",
  ): Promise<string> {
    const head = await this.tip(repo, branch);
    let parent = head;
    if (!head && branch !== from) {
      parent = await this.tip(repo, from);
      await this.api().send(
        new CreateBranchCommand({ repositoryName: repo, branchName: branch, commitId: parent }),
      );
    }
    const out = await this.api().send(
      new CreateCommitCommand({
        repositoryName: repo,
        branchName: branch,
        ...(parent ? { parentCommitId: parent } : {}),
        commitMessage: message,
        putFiles: Object.entries(files).map(([filePath, text]) => ({
          filePath,
          fileContent: Buffer.from(text),
        })),
      }),
    );
    return out.commitId ?? "";
  }

  async tip(repo: string, branch: string): Promise<string | undefined> {
    try {
      const out = await this.api().send(
        new GetBranchCommand({ repositoryName: repo, branchName: branch }),
      );
      return out.branch?.commitId;
    } catch {
      return undefined;
    }
  }

  /** Opens a PR from `source` into main as `author`; returns its id. */
  async pr(
    repo: string,
    source: string,
    title: string,
    { author = ME, description }: { author?: string; description?: string } = {},
  ): Promise<string> {
    const out = await this.api(author).send(
      new CreatePullRequestCommand({
        title,
        ...(description ? { description } : {}),
        targets: [{ repositoryName: repo, sourceReference: source, destinationReference: "main" }],
      }),
    );
    return out.pullRequest?.pullRequestId ?? "";
  }

  /** An approval rule whose pool is everyone in the account: the PR then awaits my approval. */
  async needsApproval(pullRequestId: string): Promise<void> {
    await this.api(COLLEAGUE).send(
      new CreatePullRequestApprovalRuleCommand({
        pullRequestId,
        approvalRuleName: "one reviewer",
        approvalRuleContent: JSON.stringify({
          Version: "2018-11-08",
          Statements: [
            {
              Type: "Approvers",
              NumberOfApprovalsNeeded: 1,
              ApprovalPoolMembers: [`arn:aws:iam::${ACCOUNT}:user/*`],
            },
          ],
        }),
      }),
    );
  }

  async merge(pullRequestId: string): Promise<void> {
    const pr = await this.pull(pullRequestId);
    await this.api().send(
      new MergePullRequestBySquashCommand({
        pullRequestId,
        repositoryName: pr.pullRequestTargets?.[0]?.repositoryName,
      }),
    );
  }

  async closePr(pullRequestId: string): Promise<void> {
    await this.api().send(
      new UpdatePullRequestStatusCommand({ pullRequestId, pullRequestStatus: "CLOSED" }),
    );
  }

  /** The PR as CodeCommit now has it. */
  async pull(pullRequestId: string): Promise<PullRequest> {
    const out = await this.api().send(new GetPullRequestCommand({ pullRequestId }));
    if (!out.pullRequest) throw new Error(`no PR ${pullRequestId}`);
    return out.pullRequest;
  }

  /** Every comment on the PR, oldest first, with where it was posted. */
  async comments(pullRequestId: string): Promise<PostedComment[]> {
    const out = await this.api().send(new GetCommentsForPullRequestCommand({ pullRequestId }));
    return (out.commentsForPullRequestData ?? [])
      .flatMap((group) =>
        (group.comments ?? []).map((c) => ({
          id: c.commentId ?? "",
          content: c.content ?? "",
          author: c.authorArn ?? "",
          created: c.creationDate?.getTime() ?? 0,
          ...(c.inReplyTo ? { inReplyTo: c.inReplyTo } : {}),
          ...(group.location ? { location: group.location } : {}),
        })),
      )
      .toSorted((a, b) => a.created - b.created);
  }

  /** Reaction short code → who reacted. */
  async reactions(commentId: string): Promise<Record<string, string[]>> {
    const out = await this.api().send(new GetCommentReactionsCommand({ commentId }));
    return Object.fromEntries(
      (out.reactionsForComment ?? []).map((r) => [
        r.reaction?.shortCode ?? "",
        r.reactionUsers ?? [],
      ]),
    );
  }

  async approvers(pullRequestId: string): Promise<string[]> {
    const pr = await this.pull(pullRequestId);
    const out = await this.api().send(
      new GetPullRequestApprovalStatesCommand({ pullRequestId, revisionId: pr.revisionId }),
    );
    return (out.approvals ?? [])
      .filter((a) => a.approvalState === "APPROVE")
      .map((a) => a.userArn ?? "");
  }

  /** A clone of the repository, origin at its CodeCommit HTTPS URL, on `branch`. */
  clone(repo: string, branch = "main"): string {
    const path = join(this.dir, "clones", repo);
    if (!existsSync(path)) {
      mkdirSync(join(this.dir, "clones"), { recursive: true });
      this.git(this.dir, "clone", "-q", "-b", "main", cloneUrl(repo), path);
    }
    this.git(path, "switch", "-q", branch);
    return path;
  }

  git(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, { cwd, env: this.env, encoding: "utf8" }).trim();
  }

  /** Starts lazycc on a terminal. */
  open(args: readonly string[], options: OpenOptions = {}): Tty {
    const tty = new Tty({
      command: process.execPath,
      args: [CLI, ...args],
      env: { ...this.env, ...options.env },
      ...(options.cwd ? { cwd: options.cwd } : { cwd: this.env["HOME"] ?? this.dir }),
      ...(options.cols ? { cols: options.cols } : {}),
      ...(options.rows ? { rows: options.rows } : {}),
    });
    this.ttys.push(tty);
    return tty;
  }

  /**
   * Runs lazycc off a terminal and returns what it printed. Asynchronous: the
   * stand-in CodeCommit answers from this process, which a spawnSync would block.
   */
  run(
    args: readonly string[],
    cwd?: string,
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: cwd ?? this.env["HOME"] ?? this.dir,
      env: this.env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d));
    child.stderr.on("data", (d: Buffer) => (stderr += d));
    child.on("error", (e) => (stderr += e.message));
    return new Promise((resolve) => child.on("close", (code) => resolve({ code, stdout, stderr })));
  }

  async close(): Promise<void> {
    for (const tty of this.ttys) tty.kill();
    await Promise.all(this.ttys.map((t) => t.exited));
    for (const client of this.clients.values()) client.destroy();
    this.server.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** A fresh world for each test of the file: `const world = useWorld();` then `world()` inside a test. */
export function useWorld(): () => World {
  let current: World | undefined;
  beforeEach(async () => {
    current = await World.start();
  });
  afterEach(async () => {
    await current?.close();
    current = undefined;
  });
  return () => {
    if (!current) throw new Error("useWorld: no world outside a test");
    return current;
  };
}
