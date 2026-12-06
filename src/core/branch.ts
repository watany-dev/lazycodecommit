import type { CodeCommitApi, RuleEvaluation } from "../aws/codecommit.js";
import { mapLimit } from "../aws/mapLimit.js";
import type { Git } from "../git/git.js";
import type { Config } from "../state/config.js";
import type { RepoContext } from "./context.js";
import { UserError } from "./errors.js";
import { issueBranch } from "./issues.js";
import {
  concurrency as concurrencyOf,
  listPullRequests,
  OPEN_SCAN_LIMIT,
  repositoryConsoleUrl,
} from "./pr.js";

const DEFAULT_CLOSED_LOOKBACK = 100;

/** spec: 状態の判定. */
type BranchState = "open" | "merged" | "none";

export interface BranchRow {
  readonly name: string;
  readonly isDefault: boolean;
  readonly tip: string;
  readonly state: BranchState;
  /** The open PR, or for a merged branch the PR that merged it. */
  readonly pr?: { readonly id: string; readonly title: string };
  /** An open PR whose destination is this branch; such a branch cannot be deleted. */
  readonly target?: { readonly id: string; readonly title: string };
  /** Approval rules of the open PR. */
  readonly rules?: RuleEvaluation;
  /** Against the default branch; clone only. */
  readonly ahead?: number;
  readonly behind?: number;
  /** Clone only. */
  readonly lastCommit?: { readonly date: Date; readonly author: string };
}

export interface BranchTable {
  readonly repository: string;
  readonly defaultBranch?: string;
  readonly rows: readonly BranchRow[];
}

export interface BranchDeps {
  readonly api: CodeCommitApi;
  readonly git: Git;
  readonly ctx: RepoContext;
  readonly config: Config;
}

interface Branch {
  readonly name: string;
  readonly tip: string;
  readonly lastCommit?: { readonly date: Date; readonly author: string };
}

/**
 * The branch × PR table (spec: ブランチ×PR 対応表). The branches come from the
 * API; inside a clone, tips and dates from origin's remote-tracking refs.
 */
export async function loadBranchTable(deps: BranchDeps): Promise<BranchTable> {
  const { api, git, ctx, config } = deps;
  const concurrency = concurrencyOf(config);
  const [defaultBranch, branches, open, closed] = await Promise.all([
    api.defaultBranch(ctx.repository),
    listBranches(deps, concurrency),
    listPullRequests({ state: "OPEN", limit: OPEN_SCAN_LIMIT }, deps),
    listPullRequests(
      { state: "CLOSED", limit: config.branch?.closedPrLookback ?? DEFAULT_CLOSED_LOOKBACK },
      deps,
    ),
  ]);

  const rows = await mapLimit(branches, concurrency, async (b): Promise<BranchRow> => {
    const isDefault = b.name === defaultBranch;
    const openPr = open.find((pr) => pr.sourceBranch === b.name);
    // By PR data, not `git branch --merged`, which misses squash merges. A
    // branch that gained commits after its merge counts as having no PR again.
    const merged = openPr
      ? undefined
      : closed.find((pr) => pr.isMerged && pr.sourceBranch === b.name && pr.sourceCommit === b.tip);
    const pr = openPr ?? merged;
    const target = open.find((p) => p.destinationBranch === b.name);
    const [rules, counts] = await Promise.all([
      openPr ? api.evaluateApprovalRules(openPr) : undefined,
      ctx.clone && defaultBranch && !isDefault
        ? git
            .aheadBehind(`refs/remotes/origin/${defaultBranch}`, `refs/remotes/origin/${b.name}`)
            // The default branch is not fetched into this clone: leave the column empty.
            .catch(() => undefined)
        : undefined,
    ]);
    return {
      name: b.name,
      isDefault,
      tip: b.tip,
      state: openPr ? "open" : merged ? "merged" : "none",
      ...(pr ? { pr: { id: pr.id, title: pr.title } } : {}),
      ...(target ? { target: { id: target.id, title: target.title } } : {}),
      ...(rules ? { rules } : {}),
      ...counts,
      ...(b.lastCommit ? { lastCommit: b.lastCommit } : {}),
    };
  });

  rows.sort(
    (a, b) =>
      Number(b.isDefault) - Number(a.isDefault) ||
      (b.lastCommit?.date.getTime() ?? 0) - (a.lastCommit?.date.getTime() ?? 0) ||
      a.name.localeCompare(b.name),
  );
  return {
    repository: ctx.repository,
    ...(defaultBranch ? { defaultBranch } : {}),
    rows,
  };
}

async function listBranches(deps: BranchDeps, concurrency: number): Promise<Branch[]> {
  const { api, git, ctx } = deps;
  const [names, tracked] = await Promise.all([
    api.listBranches(ctx.repository),
    ctx.clone ? git.remoteBranches() : [],
  ]);
  // The names come from CodeCommit even in a clone: a single-branch clone
  // (--depth, --single-branch) tracks only the default branch, and fetch never
  // adds the rest. Tips and dates come from git where it tracks the branch.
  const byName = new Map(tracked.map((b) => [b.name, b]));
  const tips = await mapLimit(names, concurrency, async (name) =>
    byName.has(name) ? byName.get(name)?.tip : api.branchCommit(ctx.repository, name),
  );
  // A branch deleted between the two calls has no tip; drop it.
  return names.flatMap((name, i) => {
    const tip = tips[i];
    if (!tip) return [];
    const b = byName.get(name);
    return [{ name, tip, ...(b ? { lastCommit: { date: b.date, author: b.author } } : {}) }];
  });
}

/** Deletes the branch on CodeCommit only; local branches are left alone (spec: 操作). */
/** Why the table's d refuses the row as listed, before asking; undefined when it may ask. */
export function deleteRefusal(row: BranchRow, config: Config): string | undefined {
  if (row.isDefault) return `${row.name} is the default branch.`;
  if (row.name === issueBranch(config)) return issueBranchError(row.name);
  if (row.state === "open") return `${row.name} has an open pull request (#${row.pr?.id}).`;
  if (row.target) return destinationError(row.name, row.target.id);
  return undefined;
}

export async function deleteRemoteBranch(row: BranchRow, deps: BranchDeps): Promise<void> {
  const refused = deleteRefusal(row, deps.config);
  if (refused) throw new UserError(refused);
  // The row can be minutes old: re-read the branch so the delete never drops
  // commits pushed since, or either end of a PR opened since.
  const { api, ctx } = deps;
  const tip = await api.branchCommit(ctx.repository, row.name);
  if (tip === undefined) throw new UserError(`${row.name} no longer exists on CodeCommit.`);
  if (tip !== row.tip) {
    throw new UserError(
      `${row.name} has moved since it was listed (now ${tip.slice(0, 7)}). Refresh and try again.`,
    );
  }
  await refuseOpen(row.name, deps);
  await deleteAndDrop(row.name, deps);
}

/**
 * `lazycc branch delete`: the same refusals as the table's d, read now. The
 * question names the tip, which is read again after the answer, so commits
 * pushed while it was open are never dropped.
 */
export async function deleteBranchByName(
  name: string,
  deps: BranchDeps & { readonly confirm?: (question: string) => Promise<boolean> },
): Promise<{ readonly tip: string }> {
  const { api, ctx } = deps;
  const [defaultBranch, tip] = await Promise.all([
    api.defaultBranch(ctx.repository),
    api.branchCommit(ctx.repository, name),
  ]);
  if (tip === undefined) throw new UserError(`${ctx.repository} has no branch named ${name}.`);
  if (name === defaultBranch) throw new UserError(`${name} is the default branch.`);
  if (name === issueBranch(deps.config)) throw new UserError(issueBranchError(name));
  await refuseOpen(name, deps);
  if (deps.confirm) {
    const question = `Delete ${name} (${tip.slice(0, 7)}) on CodeCommit?`;
    if (!(await deps.confirm(question)))
      throw new UserError("Aborted: the branch was not deleted.");
    const now = await api.branchCommit(ctx.repository, name);
    if (now !== tip) {
      throw new UserError(
        now === undefined
          ? `${name} no longer exists on CodeCommit.`
          : `${name} has moved since the question (now ${now.slice(0, 7)}). Run it again.`,
      );
    }
    // A PR opened from it while the question was open, with no new commit.
    await refuseOpen(name, deps);
  }
  await deleteAndDrop(name, deps);
  return { tip };
}

/** Deleting it drops every issue; lazycc leaves that to a deliberate git push. */
const issueBranchError = (name: string) =>
  `${name} holds this repository's issues (ADR 0011). Delete it with git push origin --delete ${name} if you mean to drop them.`;

async function refuseOpen(name: string, deps: BranchDeps): Promise<void> {
  const open = await listPullRequests({ state: "OPEN", limit: OPEN_SCAN_LIMIT }, deps);
  const pr = open.find((p) => p.sourceBranch === name);
  if (pr) throw new UserError(`${name} has an open pull request (#${pr.id}).`);
  const into = open.find((p) => p.destinationBranch === name);
  if (into) throw new UserError(destinationError(name, into.id));
}

async function deleteAndDrop(name: string, deps: BranchDeps): Promise<void> {
  const { api, ctx } = deps;
  await api.deleteBranch(ctx.repository, name);
  if (ctx.clone) {
    // Drop origin/<branch> too, or the table keeps showing it: a single-branch
    // clone's fetch --prune never touches a ref pr checkout fetched outside its
    // refspec. Best effort: the branch is already gone.
    await deps.git.dropRemoteBranch(name).catch(() => undefined);
  }
}

const destinationError = (branch: string, id: string): string =>
  `${branch} is the destination of an open pull request (#${id}).`;

export function branchConsoleUrl(region: string, repository: string, branch: string): string {
  const path = branch.split("/").map(encodeURIComponent).join("/");
  return repositoryConsoleUrl(region, repository, `browse/refs/heads/${path}`);
}

export const STATE_LABEL: Record<BranchState, string> = {
  open: "PR",
  merged: "merged",
  none: "-",
};

/** Marks a branch an open PR merges into; the default branch goes without, as every PR targets it. */
export function targetLabel(row: BranchRow): string {
  return row.target && !row.isDefault ? `target of #${row.target.id}` : "";
}

/** The approval rules of a row's PR in a few characters, "" when it has none. */
export function rulesSummary(rules: RuleEvaluation | undefined): string {
  if (!rules) return "";
  if (rules.overridden) return "rules overridden";
  const total = rules.satisfied.length + rules.notSatisfied.length;
  if (total === 0) return "";
  return `${rules.approved ? "✓" : "✗"} ${rules.satisfied.length}/${total} rules`;
}

/** What the branch screen does, bound to one repository. */
export interface BranchActions {
  readonly repository: string;
  /** `fetch` first runs `git fetch --prune origin` inside a clone (Ctrl+r). */
  load(opts: { readonly fetch: boolean }): Promise<BranchTable>;
  deleteBranch(row: BranchRow): Promise<void>;
  refusal(row: BranchRow): string | undefined;
  /** `git switch`; inside a clone only. */
  readonly switchBranch?: (row: BranchRow) => Promise<void>;
  consoleUrl(branch: string): string;
}

export function branchActions(deps: BranchDeps, region: string): BranchActions {
  const { git, ctx } = deps;
  return {
    repository: ctx.repository,
    async load({ fetch }) {
      if (fetch && ctx.clone) await git.fetch(["--prune"], { quiet: true });
      return loadBranchTable(deps);
    },
    deleteBranch: (row) => deleteRemoteBranch(row, deps),
    refusal: (row) => deleteRefusal(row, deps.config),
    ...(ctx.clone
      ? {
          async switchBranch(row: BranchRow) {
            // A branch only on origin is named outright: git's guess refuses
            // when another remote has a branch of the same name.
            const local = (await git.resolveCommit(`refs/heads/${row.name}`)) !== null;
            const tracking = `refs/remotes/origin/${row.name}`;
            // A single-branch clone lists the branch from CodeCommit without tracking it.
            if (!local && (await git.resolveCommit(tracking)) === null)
              await git.fetch([`+refs/heads/${row.name}:${tracking}`], { quiet: true });
            await git.switchBranch(
              row.name,
              local ? { quiet: true } : { track: tracking, quiet: true },
            );
          },
        }
      : {}),
    consoleUrl: (branch) => branchConsoleUrl(region, ctx.repository, branch),
  };
}
