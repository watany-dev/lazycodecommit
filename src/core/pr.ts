import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import type {
  CodeCommitApi,
  MergeStrategy,
  PullRequest,
  PullRequestStatus,
  RuleEvaluation,
} from "../aws/codecommit.js";
import { consoleHost } from "../aws/console.js";
import type { Git } from "../git/git.js";
import type { Config } from "../state/config.js";
import type { RepoContext } from "./context.js";
import {
  type Draft,
  draftFromCommits,
  fromEditorText,
  toEditorText,
  withTemplate,
} from "./draft.js";
import { UsageError, UserError } from "./errors.js";
import { printable } from "./text.js";

const DEFAULT_TEMPLATE = ".codecommit/pull_request_template.md";
const DEFAULT_CONCURRENCY = 8;
/** How many open PRs to read per repository. */
export const OPEN_SCAN_LIMIT = 1000;

export interface PrDeps {
  readonly git: Git;
  readonly api: CodeCommitApi;
  readonly ctx: RepoContext;
  readonly config: Config;
  /** stdin and stdout are a terminal, so we may prompt and open an editor. */
  readonly interactive: boolean;
  confirm(question: string): Promise<boolean>;
  edit(text: string): Promise<string>;
  /**
   * Null when the file does not exist. Rejects when `within` is given and the
   * path, symlinks resolved, is not inside that directory.
   */
  readFile(path: string, within?: string): Promise<string | null>;
  /** All of stdin, for `--body-file -`. */
  readStdin(): Promise<string>;
  /** Progress for the user, on stderr. */
  note(line: string): void;
}

/** Says why the clone we stand in was not used, when a flag is the reason. */
function notInClone(ctx: RepoContext, message: string): UsageError {
  return new UsageError(ctx.otherClone ? `${message} (${ctx.otherClone})` : message);
}

export function repositoryConsoleUrl(region: string, repository: string, path: string): string {
  return `https://${consoleHost(region)}/codesuite/codecommit/repositories/${encodeURIComponent(repository)}/${path}?region=${region}`;
}

export function consoleUrl(region: string, repository: string, id: string): string {
  return repositoryConsoleUrl(region, repository, `pull-requests/${id}/details`);
}

export function concurrency(config: Config): number {
  return config.concurrency ?? DEFAULT_CONCURRENCY;
}

/** The current branch has several open PRs (into different bases), and no id says which. */
export class AmbiguousPullRequestError extends UsageError {
  override name = "AmbiguousPullRequestError";
  constructor(
    branch: string,
    repository: string,
    readonly candidates: readonly PullRequest[],
  ) {
    const list = candidates.map((pr) => `#${pr.id} (into ${pr.destinationBranch})`).join(", ");
    super(
      `Several open pull requests from ${branch} in ${repository}: ${list}. Pass a pull request id.`,
    );
  }
}

/** The open PRs from `head` (into `base`, when given), most recently active first. */
async function findOpenPullRequests(
  deps: Pick<PrDeps, "api" | "ctx" | "config">,
  head: string,
  base?: string,
): Promise<PullRequest[]> {
  const prs = await listPullRequests({ state: "OPEN", limit: OPEN_SCAN_LIMIT }, deps);
  return prs.filter(
    (pr) => pr.sourceBranch === head && (base === undefined || pr.destinationBranch === base),
  );
}

/**
 * The one open PR from the current branch. Picking the most recent of several
 * would let any comment on one of them change which PR a write lands on.
 */
async function currentBranchPullRequest(
  deps: Pick<PrDeps, "api" | "ctx" | "config" | "git">,
): Promise<{ branch: string; pr?: PullRequest }> {
  const branch = await currentBranchOfClone(deps);
  const prs = await findOpenPullRequests(deps, branch);
  if (prs.length > 1) throw new AmbiguousPullRequestError(branch, deps.ctx.repository, prs);
  return prs[0] ? { branch, pr: prs[0] } : { branch };
}

/**
 * The PR as it is now: read right before a write of the user's own, after any
 * editor or question, so what others did meanwhile stays unread (spec: 未読).
 * Undefined when the read fails: the write goes ahead, and no mark follows.
 */
export async function reread(
  pr: PullRequest,
  deps: Pick<PrDeps, "api">,
): Promise<PullRequest | undefined> {
  const [now] = await deps.api.getPullRequests([pr.id], 1).catch(() => []);
  return now;
}

export interface CreateOptions {
  readonly base?: string;
  readonly head?: string;
  readonly title?: string;
  readonly body?: string;
  readonly bodyFile?: string;
  readonly fill: boolean;
  readonly push: boolean;
  readonly noPush: boolean;
  readonly dryRun: boolean;
}

export type CreateResult =
  | { readonly kind: "created"; readonly pr: PullRequest }
  | { readonly kind: "exists"; readonly pr: PullRequest }
  | {
      readonly kind: "dry-run";
      readonly repository: string;
      readonly head: string;
      readonly base: string;
      readonly title: string;
      readonly body: string;
      readonly wouldPush: boolean;
    };

export async function createPullRequest(opts: CreateOptions, deps: PrDeps): Promise<CreateResult> {
  const { git, api, ctx } = deps;
  if (opts.push && opts.noPush)
    throw new UsageError("--push and --no-push cannot be used together");
  if (opts.body !== undefined && opts.bodyFile !== undefined) {
    throw new UsageError("--body and --body-file cannot be used together");
  }
  const explicitBody =
    opts.bodyFile !== undefined ? await readBodyFile(opts.bodyFile, deps) : opts.body;
  const useEditor = !opts.fill && (opts.title === undefined || explicitBody === undefined);
  if (useEditor && !deps.interactive) {
    throw new UsageError(
      "Not a terminal: pass --fill, or both --title and --body, to create without an editor",
    );
  }

  const clone = ctx.clone;
  let head = opts.head;
  if (head === undefined) {
    if (!clone) throw notInClone(ctx, "--head is required outside a clone of the repository");
    const current = await git.currentBranch();
    if (current === null)
      throw new UserError("HEAD is detached. Switch to a branch, or pass --head.");
    head = current;
  }

  const base = opts.base ?? (await api.defaultBranch(ctx.repository));
  if (!base) throw new UserError(`${ctx.repository} has no default branch. Pass --base.`);
  if (base === head) {
    throw new UserError(
      `The head branch is the base branch (${base}). Switch to a work branch, or pass --head.`,
    );
  }

  const [existing] = await findOpenPullRequests(deps, head, base);
  if (existing) return { kind: "exists", pr: existing };

  let draft: Draft;
  let unpushed: number | null = 0;
  // A branch someone else pushed has no local copy: take it from CodeCommit as it is.
  const local = clone !== undefined && (await git.resolveCommit(`refs/heads/${head}`)) !== null;
  if (clone && local) {
    const baseRef = await localBaseRef(git, base);
    const commits = await git.commits(baseRef, `refs/heads/${head}`);
    if (commits.length === 0) {
      throw new UserError(`${head} has no commits that ${shortRef(baseRef)} does not have.`);
    }
    unpushed = await git.unpushedCount(head);
    draft = withTemplate(draftFromCommits(head, commits), await readTemplate(clone.root, deps));
  } else {
    if ((await api.branchCommit(ctx.repository, head)) === undefined) {
      throw new UserError(
        clone
          ? `No local branch named ${head}, and ${ctx.repository} has none either.`
          : `${ctx.repository} has no branch named ${head}.`,
      );
    }
    draft = { title: head, body: "" };
  }

  // Edit before pushing, so giving up in the editor leaves origin untouched.
  draft = { title: opts.title ?? draft.title, body: explicitBody ?? draft.body };
  if (useEditor) draft = fromEditorText(await deps.edit(toEditorText(draft)));
  if (draft.title.trim() === "") throw new UserError("Aborted: the title is empty.");
  checkLengths(draft);

  const wouldPush = unpushed === null || unpushed > 0;
  // A dry run with --no-push fails as the real run would, not plan a push.
  if (wouldPush) await pushIfAllowed(head, unpushed, opts, deps);

  if (opts.dryRun) {
    return {
      kind: "dry-run",
      repository: ctx.repository,
      head,
      base,
      title: draft.title,
      body: draft.body,
      wouldPush,
    };
  }
  const pr = await api.createPullRequest({
    repository: ctx.repository,
    title: draft.title,
    description: draft.body,
    sourceBranch: head,
    destinationBranch: base,
    // One token per run: the SDK resends it on retries, so a retried request
    // cannot open a second PR. A rerun is caught by the open-PR check above;
    // a token derived from the content would instead return a PR that was
    // closed since.
    clientRequestToken: randomUUID(),
  });
  return { kind: "created", pr };
}

// CreatePullRequest's limits. Checked before the push, so a long commit
// subject under --fill does not leave the branch pushed and the PR missing.
const MAX_TITLE = 150;
const MAX_BODY = 10_240;

function checkLengths(draft: Draft): void {
  if (draft.title.length > MAX_TITLE) {
    throw new UserError(
      `The title is ${draft.title.length} characters; CodeCommit takes up to ${MAX_TITLE}. Pass a shorter --title.`,
    );
  }
  if (draft.body.length > MAX_BODY) {
    throw new UserError(
      `The body is ${draft.body.length} characters; CodeCommit takes up to ${MAX_BODY}. Pass a shorter --body or --body-file.`,
    );
  }
}

async function readBodyFile(path: string, deps: PrDeps): Promise<string> {
  // "-" is stdin, as in gh.
  const text = path === "-" ? await deps.readStdin() : await deps.readFile(path);
  if (text === null) throw new UserError(`--body-file: ${path} does not exist`);
  return text.trim();
}

async function readTemplate(root: string, deps: PrDeps): Promise<string | undefined> {
  const path = deps.config.pr?.template ?? DEFAULT_TEMPLATE;
  // A repository-relative template comes from whoever can push: a symlink in it
  // must not pull ~/.aws/credentials or /proc/self/environ into the PR body.
  const text = isAbsolute(path)
    ? await deps.readFile(path)
    : await deps.readFile(join(root, path), root);
  return text ?? undefined;
}

function shortRef(ref: string): string {
  return ref.replace(/^refs\/(remotes|heads)\//, "");
}

/** Prefer origin/<base>: the local base branch is often behind or absent. Full ref, so a tag cannot shadow it. */
async function localBaseRef(git: Git, base: string): Promise<string> {
  for (const ref of [`refs/remotes/origin/${base}`, `refs/heads/${base}`]) {
    if ((await git.resolveCommit(ref)) !== null) return ref;
  }
  throw new UserError(
    `The base branch ${base} is not in this clone. Run \`git fetch origin ${base}\`.`,
  );
}

async function pushIfAllowed(
  head: string,
  unpushed: number | null,
  opts: CreateOptions,
  deps: PrDeps,
): Promise<void> {
  const why =
    unpushed === null
      ? `${head} is not on origin`
      : `${head} has ${unpushed} commit(s) not on origin`;
  if (opts.noPush) throw new UserError(`${why}, and --no-push was given.`);
  if (opts.dryRun) return;
  if (!opts.push) {
    if (!deps.interactive) throw new UserError(`${why}. Pass --push to push it to origin.`);
    if (!(await deps.confirm(`${why}. Push it to origin?`)))
      throw new UserError("Aborted: the branch was not pushed.");
  }
  deps.note(`Pushing ${head} to origin...`);
  try {
    await deps.git.push(head);
  } catch (error) {
    // git has already printed its own error on stderr.
    throw new UserError(`git push failed: ${(error as Error).message}`);
  }
}

export async function listPullRequests(
  opts: { readonly state: PullRequestStatus; readonly limit: number },
  deps: Pick<PrDeps, "api" | "ctx" | "config">,
): Promise<PullRequest[]> {
  const ids = await deps.api.listPullRequestIds(deps.ctx.repository, opts.state, opts.limit);
  const prs = await deps.api.getPullRequests(ids, concurrency(deps.config));
  return prs.toSorted((a, b) => b.lastActivityDate.getTime() - a.lastActivityDate.getTime());
}

/** The PR by id, or the open PR of the current branch when `id` is omitted. */
export async function resolvePullRequest(
  id: string | undefined,
  deps: Pick<PrDeps, "api" | "ctx" | "config" | "git">,
): Promise<PullRequest> {
  if (id !== undefined) return getPullRequest(id, deps);
  const { branch, pr } = await currentBranchPullRequest(deps);
  if (!pr) throw new UserError(`No open pull request from ${branch} in ${deps.ctx.repository}.`);
  return pr;
}

async function getPullRequest(id: string, deps: Pick<PrDeps, "api" | "ctx">): Promise<PullRequest> {
  if (!/^\d+$/.test(id)) throw new UsageError(`Not a pull request id: ${id}`);
  const [pr] = (await deps.api.getPullRequests([id], 1)) as [PullRequest];
  // Ids are unique per region, not per repository.
  if (pr.repository !== deps.ctx.repository) {
    throw new UserError(
      `#${id} belongs to ${pr.repository}, not ${deps.ctx.repository}. Pass --repo ${pr.repository}.`,
    );
  }
  return pr;
}

async function currentBranchOfClone(deps: Pick<PrDeps, "ctx" | "git">): Promise<string> {
  if (!deps.ctx.clone)
    throw notInClone(deps.ctx, "Not in a clone of the repository: pass a pull request id");
  const branch = await deps.git.currentBranch();
  if (branch === null)
    throw new UserError("HEAD is detached. Switch to a branch, or pass a pull request id.");
  return branch;
}

export interface PrStatus {
  readonly branch: string;
  readonly pr?: PullRequest;
  readonly approvers?: readonly string[];
  readonly rules?: RuleEvaluation;
  /** Who overrode the rules, when they are overridden and GetPullRequestOverrideState answered. */
  readonly overrider?: string;
  readonly mergeable?: boolean;
}

export async function pullRequestStatus(
  deps: Pick<PrDeps, "api" | "ctx" | "config" | "git">,
): Promise<PrStatus> {
  if (!deps.ctx.clone)
    throw notInClone(deps.ctx, "pr status works inside a clone of the repository");
  const { branch, pr } = await currentBranchPullRequest(deps);
  if (!pr) return { branch };
  const [approvers, rules, mergeable] = await Promise.all([
    deps.api.approvers(pr),
    deps.api.evaluateApprovalRules(pr),
    deps.api.mergeable(pr),
  ]);
  const overrider = rules.overridden ? await overriderOf(pr, deps) : undefined;
  return { branch, pr, approvers, rules, mergeable, ...(overrider ? { overrider } : {}) };
}

/** Only a nicety on top of the rules line: a refusal leaves the status without the name. */
async function overriderOf(
  pr: PullRequest,
  deps: Pick<PrDeps, "api">,
): Promise<string | undefined> {
  try {
    return (await deps.api.overrideState(pr)).overrider;
  } catch {
    return undefined;
  }
}

export interface CheckoutResult {
  readonly pr: PullRequest;
  readonly branch: string;
  /** A local branch was created to track origin. */
  readonly created: boolean;
  /** The local branch holds commits origin does not have yet. */
  readonly ahead: boolean;
}

/** Fetches the PR's source branch and switches to it, like `gh pr checkout`. */
export async function checkoutPullRequest(
  id: string,
  deps: Pick<PrDeps, "api" | "ctx" | "config" | "git">,
): Promise<CheckoutResult> {
  if (!deps.ctx.clone)
    throw notInClone(deps.ctx, "pr checkout works inside a clone of the repository");
  const { git } = deps;
  const pr = await resolvePullRequest(id, deps);
  const branch = pr.sourceBranch;
  const remote = `refs/remotes/origin/${branch}`;
  try {
    await git.fetch([`+refs/heads/${branch}:${remote}`]);
  } catch (error) {
    const hint = pr.status === "CLOSED" ? " (the source branch may have been deleted)" : "";
    throw new UserError(`git fetch origin ${branch} failed: ${(error as Error).message}${hint}`);
  }
  if ((await git.resolveCommit(`refs/heads/${branch}`)) === null) {
    // The full ref: "origin/<branch>" would pick a local branch of that name.
    await git.switchBranch(branch, { track: remote });
    return { pr, branch, created: true, ahead: false };
  }
  if ((await git.currentBranch()) !== branch) await git.switchBranch(branch);
  // Refuses, with git's own message, when the local branch has diverged.
  await git.fastForward(remote);
  // --ff-only succeeds on a branch that is ahead, so compare the tips.
  const ahead = (await git.resolveCommit("HEAD")) !== (await git.resolveCommit(remote));
  return { pr, branch, created: false, ahead };
}

function requireOpen(pr: PullRequest): void {
  if (pr.status === "CLOSED")
    throw new UserError(`#${pr.id} is already ${pr.isMerged ? "merged" : "closed"}.`);
}

/**
 * A comment's text from -b, -F or the editor (with `initial` in it), trimmed.
 * The caller has checked that a terminal is there when neither flag is given.
 */
export async function commentBody(
  opts: { readonly body?: string; readonly bodyFile?: string },
  initial: string,
  deps: PrDeps,
): Promise<string> {
  const body = (
    opts.bodyFile !== undefined
      ? await readBodyFile(opts.bodyFile, deps)
      : (opts.body ?? (await deps.edit(initial)))
  ).trim();
  if (body === "") throw new UserError("Aborted: the comment is empty.");
  return body;
}

export async function approvePullRequest(
  id: string | undefined,
  approve: boolean,
  deps: Pick<PrDeps, "api" | "ctx" | "config" | "git">,
): Promise<PullRequest> {
  const pr = await resolvePullRequest(id, deps);
  requireOpen(pr);
  await deps.api.setApproval(pr, approve);
  return pr;
}

export interface OverrideResult {
  readonly pr: PullRequest;
  /** False when the rules were already the way asked: nothing was sent. */
  readonly changed: boolean;
}

/** Sets the approval rules aside, or reapplies them (ADR 0012). */
export async function overridePullRequest(
  id: string | undefined,
  override: boolean,
  deps: Pick<PrDeps, "api" | "ctx" | "config" | "git">,
): Promise<OverrideResult> {
  const pr = await resolvePullRequest(id, deps);
  requireOpen(pr);
  const rules = await deps.api.evaluateApprovalRules(pr);
  if (rules.overridden === override) return { pr, changed: false };
  // Overriding nothing would let a rule that fails after the next push through unseen.
  if (override && rules.notSatisfied.length === 0)
    throw new UserError(`#${pr.id} has no unsatisfied approval rules: nothing to override.`);
  try {
    await deps.api.overrideApprovalRules(pr, override);
  } catch (error) {
    if ((error as Error).name === "OverrideAlreadySetException") return { pr, changed: false };
    throw error;
  }
  return { pr, changed: true };
}

export async function mergePullRequest(
  id: string | undefined,
  strategy: MergeStrategy,
  deps: Pick<PrDeps, "api" | "ctx" | "config" | "git">,
): Promise<PullRequest> {
  const pr = await resolvePullRequest(id, deps);
  requireOpen(pr);
  try {
    return await deps.api.merge(pr, strategy);
  } catch (error) {
    if ((error as Error).name === "PullRequestApprovalRulesNotSatisfiedException")
      throw new UserError(
        `#${pr.id}'s approval rules are not satisfied yet. Get the approvals, or set the rules aside with \`lazycc pr override ${pr.id}\`.`,
      );
    throw error;
  }
}

/** The closed PR, and the PR as read before: what the unread mark compares (spec: 未読). */
export async function closePullRequest(
  id: string | undefined,
  deps: Pick<PrDeps, "api" | "ctx" | "config" | "git">,
): Promise<{ pr: PullRequest; before: PullRequest }> {
  const before = await resolvePullRequest(id, deps);
  requireOpen(before);
  return { pr: await deps.api.close(before), before };
}

export function alreadyOpen(pr: PullRequest): string {
  return `A pull request from ${pr.sourceBranch} into ${pr.destinationBranch} is already open: #${pr.id} ${printable(pr.title)}`;
}

export interface ReopenResult {
  /** "exists": an open PR from the same branches was found, and none was opened. */
  readonly kind: "reopened" | "exists";
  readonly pr: PullRequest;
  /** The closed PR, whose drafts and read mark move to `pr`. */
  readonly from: PullRequest;
}

/**
 * spec: PR の再オープン. CodeCommit cannot set a closed PR back to OPEN, so this
 * opens a new PR from the closed one's branches, title and description.
 */
export async function reopenPullRequest(
  id: string,
  deps: Pick<PrDeps, "api" | "ctx" | "config">,
): Promise<ReopenResult> {
  const from = await getPullRequest(id, deps);
  if (from.status === "OPEN") throw new UserError(`#${id} is already open.`);
  if (from.isMerged)
    throw new UserError(`#${id} is merged, and a merged pull request cannot be reopened.`);
  const [existing] = await findOpenPullRequests(deps, from.sourceBranch, from.destinationBranch);
  if (existing) return { kind: "exists", pr: existing, from };
  for (const [what, branch] of [
    ["source", from.sourceBranch],
    ["destination", from.destinationBranch],
  ]) {
    if ((await deps.api.branchCommit(from.repository, branch as string)) === undefined) {
      throw new UserError(
        `#${id}'s ${what} branch ${branch} no longer exists in ${from.repository}. Push it again, then retry.`,
      );
    }
  }
  const note = `Reopened from #${id}.`;
  const noted = from.description ? `${from.description}\n\n${note}` : note;
  const pr = await deps.api.createPullRequest({
    repository: from.repository,
    title: from.title,
    // The old description already fit; a note that would not is left off.
    description: noted.length > MAX_BODY ? from.description : noted,
    sourceBranch: from.sourceBranch,
    destinationBranch: from.destinationBranch,
    clientRequestToken: randomUUID(),
  });
  return { kind: "reopened", pr, from };
}

export interface EditOptions {
  readonly title?: string;
  readonly body?: string;
  readonly bodyFile?: string;
}

export interface EditResult {
  readonly pr: PullRequest;
  /** The PR as read right before the update: for the unread mark (spec: 未読). */
  readonly before: PullRequest | undefined;
  /** What was sent to CodeCommit; empty when the PR already said this. */
  readonly changed: readonly ("title" | "description")[];
}

/** Changes the title or description; the fields not given stay as they are. */
export async function editPullRequest(
  id: string | undefined,
  opts: EditOptions,
  deps: PrDeps,
): Promise<EditResult> {
  if (opts.body !== undefined && opts.bodyFile !== undefined) {
    throw new UsageError("--body and --body-file cannot be used together");
  }
  const useEditor =
    opts.title === undefined && opts.body === undefined && opts.bodyFile === undefined;
  if (useEditor && !deps.interactive) {
    throw new UsageError("Not a terminal: pass --title, --body or --body-file");
  }
  if (opts.title !== undefined && opts.title.trim() === "") {
    throw new UsageError("--title cannot be empty");
  }
  const first = await resolvePullRequest(id, deps);
  let pr = first;
  // CodeCommit answers PullRequestAlreadyClosedException.
  requireOpen(pr);
  // Trimmed and LF, as the editor gives text back: a description written with
  // CRLF must not count as changed when the user changed nothing.
  const current = fromEditorText(toEditorText({ title: pr.title, body: pr.description }));
  let draft: Draft = {
    title: opts.title?.trim() ?? current.title,
    body:
      opts.bodyFile !== undefined
        ? await readBodyFile(opts.bodyFile, deps)
        : (opts.body?.trim() ?? current.body),
  };
  if (useEditor) draft = fromEditorText(await deps.edit(toEditorText(current)));
  if (draft.title === "") throw new UserError("Aborted: the title is empty.");
  checkLengths(draft);

  const changed: ("title" | "description")[] = [];
  const unchanged = draft.title === current.title && draft.body === current.body;
  const before = unchanged ? first : await reread(first, deps);
  if (draft.title !== current.title) {
    pr = await deps.api.updateTitle(pr, draft.title);
    changed.push("title");
  }
  if (draft.body !== current.body) {
    try {
      pr = await deps.api.updateDescription(pr, draft.body);
    } catch (error) {
      if (changed.length > 0)
        deps.note(`Updated the title of #${pr.id}; the description was not updated.`);
      throw error;
    }
    changed.push("description");
  }
  return { pr, before, changed };
}
