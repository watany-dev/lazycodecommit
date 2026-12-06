import type {
  CodeCommitApi,
  MergeStrategy,
  NewPullRequest,
  PullRequest,
} from "../aws/codecommit.js";
import type { CommentThread, ReviewApi } from "../aws/review.js";
import type { Commit, Git } from "../git/git.js";
import type { LocalState } from "../state/local.js";

export function fakeGit(overrides: Partial<Git> = {}): Git {
  return {
    topLevel: async () => "/work",
    currentBranch: async () => "topic",
    remoteUrl: async () => "https://git-codecommit.ap-northeast-1.amazonaws.com/v1/repos/demo",
    resolveCommit: async (ref) => (ref.includes("missing") ? null : "c0ffee"),
    unpushedCount: async () => 0,
    commits: async (): Promise<Commit[]> => [{ subject: "Add thing", body: "Because." }],
    push: async () => {},
    fetch: async () => {},
    switchBranch: async () => {},
    dropRemoteBranch: async () => {},
    fastForward: async () => {},
    clone: async () => {},
    mergeBase: async () => "base0",
    diffTree: async () => [],
    diff: async () => new Uint8Array(),
    blob: async () => Buffer.from(""),
    firstParentLog: async () => [],
    remoteBranches: async () => [],
    aheadBehind: async () => ({ ahead: 0, behind: 0 }),
    ...overrides,
  };
}

export function pullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    id: "1",
    title: "A pull request",
    description: "",
    status: "OPEN",
    authorArn: "arn:aws:iam::123456789012:user/alice",
    repository: "demo",
    sourceBranch: "topic",
    destinationBranch: "main",
    sourceCommit: "s1",
    destinationCommit: "d1",
    isMerged: false,
    revisionId: "r1",
    creationDate: new Date("2026-11-01T00:00:00Z"),
    lastActivityDate: new Date("2026-11-02T00:00:00Z"),
    approvalRules: [],
    ...overrides,
  };
}

function closed(pr: PullRequest, isMerged: boolean): PullRequest {
  return pullRequest({ ...pr, status: "CLOSED", isMerged });
}

export interface FakeApi extends CodeCommitApi {
  readonly created: NewPullRequest[];
  /** Every write to an existing PR, in order: "comment 1 LGTM", "approve 1", "merge 1 squash"... */
  readonly writes: string[];
}

export function fakeApi(prs: PullRequest[] = [], overrides: Partial<CodeCommitApi> = {}): FakeApi {
  const created: NewPullRequest[] = [];
  const writes: string[] = [];
  const api: FakeApi = {
    created,
    writes,
    region: async () => "us-west-2",
    callerArn: async () => "arn:aws:iam::123456789012:user/me",
    credentialId: async () => "AKIAFAKE",
    listRepositories: async () => [...new Set(prs.map((p) => p.repository))].toSorted(),
    defaultBranch: async () => "main",
    cloneUrls: async (repo) => ({
      https: `https://git-codecommit.us-west-2.amazonaws.com/v1/repos/${repo}`,
      ssh: `ssh://git-codecommit.us-west-2.amazonaws.com/v1/repos/${repo}`,
    }),
    listBranches: async () => ["main", "topic"],
    deleteBranch: async () => {},
    branchCommit: async (_repo, branch) => (branch === "missing" ? undefined : "r0ffee"),
    listPullRequestIds: async (repo, status, limit) =>
      prs
        .filter((p) => p.status === status && p.repository === repo)
        .map((p) => p.id)
        .slice(0, limit),
    getPullRequests: async (ids) =>
      ids.map((id) => {
        const pr = prs.find((p) => p.id === id);
        if (!pr)
          throw Object.assign(new Error(`${id} does not exist`), {
            name: "PullRequestDoesNotExistException",
          });
        return pr;
      }),
    createPullRequest: async (input) => {
      created.push(input);
      return pullRequest({
        id: "42",
        title: input.title,
        description: input.description,
        sourceBranch: input.sourceBranch,
        destinationBranch: input.destinationBranch,
        repository: input.repository,
      });
    },
    approvers: async () => ["arn:aws:sts::123456789012:assumed-role/Dev/bob"],
    evaluateApprovalRules: async () => ({
      approved: false,
      overridden: false,
      satisfied: ["one"],
      notSatisfied: ["two"],
    }),
    mergeable: async () => true,
    postComment: async (pr, content) => {
      writes.push(`comment ${pr.id} ${content}`);
      return "c1";
    },
    setApproval: async (pr, approve) =>
      void writes.push(`${approve ? "approve" : "revoke"} ${pr.id}`),
    overrideApprovalRules: async (pr, override) =>
      void writes.push(`${override ? "override" : "revoke-override"} ${pr.id}`),
    overrideState: async () => ({ overridden: false }),
    merge: async (pr, strategy: MergeStrategy) => {
      writes.push(`merge ${pr.id} ${strategy}`);
      return closed(pr, true);
    },
    updateTitle: async (pr, title) => {
      writes.push(`title ${pr.id} ${title}`);
      return pullRequest({ ...pr, title });
    },
    updateDescription: async (pr, description) => {
      writes.push(`description ${pr.id} ${description}`);
      return pullRequest({ ...pr, description });
    },
    getFolder: async () => undefined,
    getFile: async () => undefined,
    createBranch: async (repo, branch, commitId) =>
      void writes.push(`branch ${repo} ${branch} ${commitId}`),
    createCommit: async (input) => {
      writes.push(`commit ${input.branch} ${input.message}`);
      return "n3wc0mm1t";
    },
    differences: async () => [],
    blob: async () => new Uint8Array(),
    close: async (pr) => {
      writes.push(`close ${pr.id}`);
      return closed(pr, false);
    },
    ...overrides,
  };
  return api;
}

export interface FakeState extends LocalState {
  readonly identities: Map<string, string>;
  readonly seenAt: Map<string, Date>;
  readonly sections: Map<string, unknown>;
  readonly draftLists: Map<string, unknown>;
}

export function fakeState(): FakeState {
  const identities = new Map<string, string>();
  const seenAt = new Map<string, Date>();
  const sections = new Map<string, unknown>();
  const draftLists = new Map<string, unknown>();
  return {
    identities,
    seenAt,
    sections,
    draftLists,
    flush: async () => {},
    identity: {
      get: async (k) => identities.get(k),
      set: async (k, v) => void identities.set(k, v),
    },
    seen: {
      all: async () => new Map(seenAt),
      mark: async (k, at, replaces = []) => {
        for (const r of replaces) seenAt.delete(r);
        if (!((seenAt.get(k)?.getTime() ?? Number.NaN) >= at.getTime())) seenAt.set(k, at);
      },
    },
    drafts: {
      get: async (k) => ({ value: draftLists.get(k) }),
      update: async (k, change) => {
        const v: unknown[] = JSON.parse(JSON.stringify(change(draftLists.get(k))));
        if (v.length === 0) draftLists.delete(k);
        else draftLists.set(k, v);
        return { value: v };
      },
    },
    cache: {
      get: async (k) => sections.get(k),
      set: async (k, v) => void sections.set(k, JSON.parse(JSON.stringify(v))),
    },
  };
}

export interface FakeReviewApi extends ReviewApi {
  /** Every write, in order: "comment 6 LGTM", "reply k1 Thanks", "edit k1 Fixed", "delete k1"... */
  readonly writes: string[];
}

/**
 * The review screen's calls for the CLI's comment and draft commands: `threads`
 * are every PR's comments, `blobs` the file contents by blob id. Calls the
 * commands never make are left out.
 */
export function fakeReviewApi(
  threads: CommentThread[] = [],
  overrides: Partial<ReviewApi> = {},
  blobs: Record<string, string> = {},
): FakeReviewApi {
  const writes: string[] = [];
  let next = 0;
  const posted = () => ({ commentId: `n${++next}` });
  const api: Partial<FakeReviewApi> = {
    writes,
    getComments: async () => threads,
    postComment: async (p) => {
      const at = p.location
        ? ` ${p.location.filePath}:${p.location.filePosition}:${p.location.relativeFileVersion}`
        : "";
      writes.push(`comment ${p.pullRequestId}${at} ${p.content}`);
      return posted();
    },
    postCommentReply: async (p) => {
      writes.push(`reply ${p.inReplyTo} ${p.content}`);
      return posted();
    },
    updateComment: async (p) => {
      writes.push(`edit ${p.commentId} ${p.content}`);
      return { commentId: p.commentId };
    },
    deleteComment: async (p) => {
      writes.push(`delete ${p.commentId}`);
      return { commentId: p.commentId };
    },
    getBlobContent: async (_repo, blobId) => new TextEncoder().encode(blobs[blobId] ?? ""),
    ...overrides,
  };
  return api as FakeReviewApi;
}
