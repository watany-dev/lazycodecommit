// A small stand-in for CodeCommit (JSON 1.1) and STS, backed by bare git
// repositories, so realcheck.mjs can be run end to end without AWS. It answers
// the way lazycc assumes CodeCommit answers; the real run shows where it differs.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const ACCOUNT = "123456789012";

/** Access key id → caller. A limited caller is refused every CodeCommit call. */
export const USERS = {
  AKIDMAIN: { arn: `arn:aws:iam::${ACCOUNT}:user/alice` },
  AKIDOTHER: { arn: `arn:aws:sts::${ACCOUNT}:assumed-role/Reviewer/bob` },
  AKIDLIMITED: { arn: `arn:aws:iam::${ACCOUNT}:user/carol`, limited: true },
};

const stsIdentity = (u) =>
  `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>${u.arn}</Arn><UserId>AIDMOCK</UserId><Account>${ACCOUNT}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>mock</RequestId></ResponseMetadata></GetCallerIdentityResponse>`;
const STS_DENIED =
  '<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>InvalidClientTokenId</Code><Message>The security token included in the request is invalid.</Message></Error><RequestId>mock</RequestId></ErrorResponse>';

class ApiError extends Error {
  constructor(name, message) {
    super(message);
    this.name = name;
  }
}

// Seconds the mock's clock runs behind, so a seed script can date what it creates in the past.
let lag = 0;
const now = () => Date.now() / 1000 - lag;
const b64 = (buf) => Buffer.from(buf).toString("base64");
const strip = (ref) => ref.replace("refs/heads/", "");
// * and ? as in approval pool ARNs; no RegExp, so patterns are taken literally.
const glob = (p, t) =>
  p === ""
    ? t === ""
    : p[0] === "*"
      ? glob(p.slice(1), t) || (t !== "" && glob(p, t.slice(1)))
      : t !== "" && (p[0] === "?" || p[0] === t[0]) && glob(p.slice(1), t.slice(1));

/**
 * Approval pool matching as the AWS CLI reference describes it: the short form
 * counts user/[path/]<name> and federated-user/<name>, and reaches a role
 * session only through a wildcard name (#153).
 */
function inPool(member, arn) {
  if (member.startsWith("arn:")) return glob(member, arn);
  const [, account, name] = /^CodeCommitApprovers:(\d+):(.+)$/.exec(member) ?? [];
  const parts = arn.split(":");
  if (!name || parts[4] !== account) return false;
  const [type, ...rest] = parts[5].split("/");
  if (type === "assumed-role") return /[*?]/.test(name) && glob(name, rest.at(-1));
  return (type === "user" || type === "federated-user") && glob(name, rest.at(-1));
}

/** A PR as CodeCommit returns it, without the mock's bookkeeping. */
const view = (pr) => {
  const { events: _events, approvals: _approvals, rules, override: _override, ...rest } = pr;
  return {
    ...rest,
    approvalRules: [...rules].map(([approvalRuleName, { content }]) => ({
      approvalRuleName,
      approvalRuleContent: content,
    })),
  };
};

function touch(pr, type, actor) {
  pr.lastActivityDate = now();
  pr.events.push({
    pullRequestId: pr.pullRequestId,
    eventDate: pr.lastActivityDate,
    pullRequestEventType: type,
    actorArn: actor,
  });
}

function person(line) {
  const m = /^(.*) <(.*)> (\d+ [+-]\d{4})$/.exec(line ?? "") ?? [];
  return { name: m[1], email: m[2], date: m[3] };
}

function finishMerge(pr, caller) {
  const t = pr.pullRequestTargets[0];
  t.mergeMetadata = { isMerged: true, mergedBy: caller };
  pr.pullRequestStatus = "CLOSED";
  touch(pr, "PULL_REQUEST_MERGE_STATE_CHANGED", caller);
  return { pullRequest: view(pr) };
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/x-amz-json-1.1" });
  res.end(JSON.stringify(payload));
}

// lazycc assumes CodeCommit counts UTF-16 units, as CommentInput does (#99).
function checkSize(content) {
  if (content.length > 10240)
    throw new ApiError("CommentContentSizeLimitExceededException", "comment too long");
}

/** `users` replaces the USERS table (access key id → caller), as the demo recording does. */
export function startMockServer(gitRoot, { users: callers = USERS } = {}) {
  mkdirSync(gitRoot, { recursive: true });
  const repos = new Map();
  const prs = new Map();
  const comments = [];
  /** commentId → caller ARN → reaction value. */
  const reactions = {};
  const postComment = (input, c) => {
    checkSize(input.content);
    const pr = prOf(input.pullRequestId);
    const comment = newComment(input.content, c.caller.arn);
    comments.push({ ...input, comment });
    touch(pr, "PULL_REQUEST_COMMENT", c.caller.arn);
    return {
      repositoryName: input.repositoryName,
      pullRequestId: input.pullRequestId,
      beforeCommitId: input.beforeCommitId,
      afterCommitId: input.afterCommitId,
      ...(input.location ? { location: input.location } : {}),
      comment,
    };
  };
  const postReply = ({ inReplyTo, content }, c) => {
    const parent = comments.find((x) => x.comment.commentId === inReplyTo);
    if (!parent) throw new ApiError("CommentDoesNotExistException", "no such comment");
    checkSize(content);
    const comment = { ...newComment(content, c.caller.arn), inReplyTo };
    comments.push({ ...parent, comment });
    touch(prOf(parent.pullRequestId), "PULL_REQUEST_COMMENT", c.caller.arn);
    return { comment };
  };
  // clientRequestToken → the first request's parameters and answer, as CodeCommit keeps them.
  const tokens = new Map();
  const idempotent = (input, post) => {
    const { clientRequestToken: token, ...params } = input;
    if (!token) return post();
    const key = JSON.stringify(params);
    const seen = tokens.get(token);
    if (seen && seen.key !== key)
      throw new ApiError(
        "IdempotencyParameterMismatchException",
        "token reused with other parameters",
      );
    if (seen) return seen.answer;
    const answer = post();
    tokens.set(token, { key, answer });
    return answer;
  };
  let nextPr = 1;

  const git = (repo, args, input) =>
    execFileSync("git", ["-C", join(gitRoot, repo), ...args], {
      encoding: input === undefined ? "utf8" : undefined,
      input,
      stdio: ["pipe", "pipe", "pipe"],
    });
  const tryGit = (repo, args) => {
    try {
      return git(repo, args).trim();
    } catch {
      return undefined;
    }
  };
  const tip = (repo, branch) =>
    tryGit(repo, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
  const commitOf = (repo, spec) => {
    // CodeCommit takes no abbreviated commit ID; a branch of that name is still a branch.
    if (/^[0-9a-f]{7,39}$/i.test(spec) && !branches(repo).includes(spec))
      throw new ApiError("CommitDoesNotExistException", `Could not find commit ${spec}`);
    const id = tryGit(repo, ["rev-parse", "--verify", `${spec}^{commit}`]);
    if (!id) throw new ApiError("CommitDoesNotExistException", `Could not find commit ${spec}`);
    return id;
  };
  const branches = (repo) =>
    (tryGit(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]) ?? "")
      .split("\n")
      .filter(Boolean);

  const repoOf = (name, region) => {
    const r = repos.get(name);
    if (!r) throw new ApiError("RepositoryDoesNotExistException", `${name} does not exist`);
    if (!r.defaultBranch) {
      const all = branches(name);
      r.defaultBranch = all.includes("main") ? "main" : all[0];
    }
    return {
      repositoryName: name,
      repositoryId: r.id,
      accountId: ACCOUNT,
      Arn: `arn:aws:codecommit:${region}:${ACCOUNT}:${name}`,
      ...(r.defaultBranch ? { defaultBranch: r.defaultBranch } : {}),
      cloneUrlHttp: `https://git-codecommit.${region}.amazonaws.com/v1/repos/${name}`,
      cloneUrlSsh: `ssh://git-codecommit.${region}.amazonaws.com/v1/repos/${name}`,
      creationDate: r.created,
      lastModifiedDate: r.created,
    };
  };

  /** CodeCommit moves an open PR's source commit when its branch is pushed. */
  const prOf = (id) => {
    const pr = prs.get(String(id));
    if (!pr)
      throw new ApiError("PullRequestDoesNotExistException", `Pull request ${id} does not exist`);
    const t = pr.pullRequestTargets[0];
    if (pr.pullRequestStatus === "OPEN") {
      const branch = t.sourceReference.replace("refs/heads/", "");
      const current = tip(t.repositoryName, branch);
      if (current && current !== t.sourceCommit) {
        t.sourceCommit = current;
        pr.revisionId = randomUUID();
        // Assumed: an override belongs to the revision it was set on (realcheck override.push).
        pr.override = null;
        touch(pr, "PULL_REQUEST_SOURCE_REFERENCE_UPDATED", pr.authorArn);
      }
      const dest = tip(t.repositoryName, t.destinationReference.replace("refs/heads/", ""));
      if (dest) t.destinationCommit = dest;
    }
    return pr;
  };

  const openPr = (id) => {
    const pr = prOf(id);
    if (pr.pullRequestStatus !== "OPEN")
      throw new ApiError("PullRequestAlreadyClosedException", "closed");
    return pr;
  };

  const mergeCheck = (input) => {
    const pr = openPr(input.pullRequestId);
    const t = pr.pullRequestTargets[0];
    if (input.sourceCommitId && input.sourceCommitId !== t.sourceCommit)
      throw new ApiError(
        "TipOfSourceReferenceIsDifferentException",
        "The tip of the source branch has changed.",
      );
    return { pr, t, dest: t.destinationReference };
  };

  const ops = {
    CreateRepository({ repositoryName }, c) {
      if (repos.has(repositoryName)) throw new ApiError("RepositoryNameExistsException", "exists");
      execFileSync("git", ["init", "-q", "--bare", join(gitRoot, repositoryName)]);
      repos.set(repositoryName, { id: randomUUID(), created: now() });
      return { repositoryMetadata: repoOf(repositoryName, c.region) };
    },
    DeleteRepository({ repositoryName }) {
      const r = repos.get(repositoryName);
      repos.delete(repositoryName);
      rmSync(join(gitRoot, repositoryName), { recursive: true, force: true });
      return r ? { repositoryId: r.id } : {};
    },
    GetRepository: ({ repositoryName }, c) => ({
      repositoryMetadata: repoOf(repositoryName, c.region),
    }),
    // CodeBuild and CodePipeline (ADR 0010): one existing project and pipeline
    // whose runs built commits from another repository.
    ListBuildsForProject({ projectName }) {
      if (projectName !== "rc-check")
        throw new ApiError("ResourceNotFoundException", `Project cannot be found: ${projectName}`);
      return { ids: ["rc-check:1"] };
    },
    BatchGetBuilds: ({ ids }, c) => ({
      builds: ids.map((id) => ({
        id,
        arn: `arn:aws:codebuild:${c.region}:${ACCOUNT}:build/${id}`,
        buildStatus: "SUCCEEDED",
        resolvedSourceVersion: "0123456789abcdef0123456789abcdef01234567",
        source: { type: "CODECOMMIT" },
        // Started by hand: CodeBuild names the IAM user, which the report must not keep.
        initiator: "alice",
        startTime: now(),
      })),
    }),
    ListPipelineExecutions({ pipelineName }) {
      if (pipelineName !== "rc-release")
        throw new ApiError(
          "PipelineNotFoundException",
          `Account '${ACCOUNT}' does not have a pipeline with name '${pipelineName}'`,
        );
      return {
        pipelineExecutionSummaries: [
          {
            pipelineExecutionId: "e-1",
            status: "Succeeded",
            startTime: now(),
            lastUpdateTime: now(),
            sourceRevisions: [
              { actionName: "Source", revisionId: "0123456789abcdef0123456789abcdef01234567" },
            ],
          },
        ],
      };
    },
    ListRepositories: () => ({
      repositories: [...repos].map(([name, r]) => ({ repositoryName: name, repositoryId: r.id })),
    }),
    ListBranches: ({ repositoryName }, c) => (
      repoOf(repositoryName, c.region), { branches: branches(repositoryName) }
    ),
    GetBranch({ repositoryName, branchName }, c) {
      repoOf(repositoryName, c.region);
      const commitId = tip(repositoryName, branchName);
      if (!commitId)
        throw new ApiError("BranchDoesNotExistException", `${branchName} does not exist`);
      return { branch: { branchName, commitId } };
    },
    CreateBranch({ repositoryName, branchName, commitId }, c) {
      repoOf(repositoryName, c.region);
      if (tip(repositoryName, branchName))
        throw new ApiError("BranchNameExistsException", `${branchName} already exists`);
      git(repositoryName, [
        "update-ref",
        `refs/heads/${branchName}`,
        commitOf(repositoryName, commitId),
      ]);
      return {};
    },
    // putFiles only, as lazycc's issues write them (ADR 0011).
    CreateCommit({ repositoryName, branchName, parentCommitId, commitMessage, putFiles }, c) {
      repoOf(repositoryName, c.region);
      const head = tip(repositoryName, branchName);
      if (!parentCommitId && (head || branches(repositoryName).length > 0))
        throw new ApiError("ParentCommitIdRequiredException", "A parent commit ID is required");
      if (parentCommitId && !head)
        throw new ApiError("BranchDoesNotExistException", `${branchName} does not exist`);
      if (parentCommitId && parentCommitId !== head)
        throw new ApiError(
          "ParentCommitIdOutdatedException",
          "The parent commit ID is not the tip",
        );
      const index = join(gitRoot, `${repositoryName}.index-${randomUUID()}`);
      const env = { ...process.env, GIT_INDEX_FILE: index };
      const plumb = (args, input) =>
        execFileSync("git", ["-C", join(gitRoot, repositoryName), ...args], {
          encoding: "utf8",
          env,
          input,
        }).trim();
      try {
        if (head) plumb(["read-tree", head]);
        for (const f of putFiles ?? []) {
          const blob = plumb(
            ["hash-object", "-w", "--stdin"],
            Buffer.from(f.fileContent, "base64"),
          );
          plumb(["update-index", "--add", "--cacheinfo", `100644,${blob},${f.filePath}`]);
        }
        const tree = plumb(["write-tree"]);
        if (head && tree === plumb(["rev-parse", `${head}^{tree}`]))
          throw new ApiError("NoChangeException", "The commit makes no changes");
        const commitId = plumb([
          "-c",
          `user.name=${c.caller.arn.split("/").pop()}`,
          "-c",
          "user.email=mock@example.com",
          "commit-tree",
          tree,
          ...(head ? ["-p", head] : []),
          "-m",
          commitMessage ?? "",
        ]);
        git(repositoryName, [
          "update-ref",
          `refs/heads/${branchName}`,
          commitId,
          ...(head ? [head] : []),
        ]);
        return { commitId, treeId: tree };
      } finally {
        rmSync(index, { force: true });
      }
    },
    DeleteBranch({ repositoryName, branchName }) {
      const commitId = tip(repositoryName, branchName);
      if (!commitId)
        throw new ApiError("BranchDoesNotExistException", `${branchName} does not exist`);
      git(repositoryName, ["update-ref", "-d", `refs/heads/${branchName}`]);
      return { deletedBranch: { branchName, commitId } };
    },
    CreatePullRequest({ title, description, targets }, c) {
      // Characters, not bytes (realcheck, 2026-11-18).
      if ([...title].length > 150)
        throw new ApiError("InvalidTitleException", "cannot exceed 150 valid characters");
      const [{ repositoryName, sourceReference, destinationReference }] = targets;
      repoOf(repositoryName, c.region);
      const source = tip(repositoryName, strip(sourceReference));
      const dest = tip(
        repositoryName,
        strip(destinationReference ?? repos.get(repositoryName).defaultBranch),
      );
      if (!source)
        throw new ApiError("ReferenceDoesNotExistException", `${sourceReference} does not exist`);
      const id = String(nextPr++);
      const pr = {
        pullRequestId: id,
        title,
        ...(description ? { description } : {}),
        pullRequestStatus: "OPEN",
        authorArn: c.caller.arn,
        creationDate: now(),
        lastActivityDate: now(),
        revisionId: randomUUID(),
        clientRequestToken: randomUUID(),
        pullRequestTargets: [
          {
            repositoryName,
            sourceReference: `refs/heads/${strip(sourceReference)}`,
            destinationReference: `refs/heads/${strip(destinationReference)}`,
            sourceCommit: source,
            destinationCommit: dest,
            mergeBase: tryGit(repositoryName, ["merge-base", source, dest]),
            mergeMetadata: { isMerged: false },
          },
        ],
        events: [],
        approvals: new Set(),
        rules: new Map(),
        override: null,
      };
      prs.set(id, pr);
      touch(pr, "PULL_REQUEST_CREATED", c.caller.arn);
      return { pullRequest: view(pr) };
    },
    GetPullRequest: ({ pullRequestId }) => ({ pullRequest: view(prOf(pullRequestId)) }),
    ListPullRequests({ repositoryName, pullRequestStatus }, c) {
      repoOf(repositoryName, c.region);
      const ids = [...prs.values()]
        .filter((p) => p.pullRequestTargets[0].repositoryName === repositoryName)
        .filter((p) => !pullRequestStatus || p.pullRequestStatus === pullRequestStatus)
        .map((p) => p.pullRequestId)
        .toReversed();
      return { pullRequestIds: ids };
    },
    GetPullRequestApprovalStates: ({ pullRequestId }) => ({
      approvals: [...prOf(pullRequestId).approvals].map((userArn) => ({
        userArn,
        approvalState: "APPROVE",
      })),
    }),
    EvaluatePullRequestApprovalRules({ pullRequestId, revisionId }) {
      const pr = prOf(pullRequestId);
      const rules = [...pr.rules];
      const met = ([, { needed, pool }]) =>
        [...pr.approvals].filter((arn) => !pool || pool.some((m) => inPool(m, arn))).length >=
        needed;
      const notSatisfied = rules.filter((r) => !met(r)).map(([name]) => name);
      const overridden = pr.override !== null;
      return {
        evaluation: {
          approved: overridden || notSatisfied.length === 0,
          overridden,
          approvalRulesSatisfied: rules.filter(met).map(([name]) => name),
          approvalRulesNotSatisfied: notSatisfied,
        },
        revisionId,
      };
    },
    CreatePullRequestApprovalRule({ pullRequestId, approvalRuleName, approvalRuleContent }, c) {
      const pr = prOf(pullRequestId);
      const st = JSON.parse(approvalRuleContent).Statements?.[0];
      pr.rules.set(approvalRuleName, {
        needed: st?.NumberOfApprovalsNeeded ?? 1,
        pool: st?.ApprovalPoolMembers,
        content: approvalRuleContent,
      });
      touch(pr, "PULL_REQUEST_APPROVAL_RULE_CREATED", c.caller.arn);
      return { approvalRule: { approvalRuleName, approvalRuleContent } };
    },
    DeletePullRequestApprovalRule({ pullRequestId, approvalRuleName }, c) {
      const pr = prOf(pullRequestId);
      pr.rules.delete(approvalRuleName);
      touch(pr, "PULL_REQUEST_APPROVAL_RULE_DELETED", c.caller.arn);
      return { approvalRuleId: approvalRuleName };
    },
    OverridePullRequestApprovalRules({ pullRequestId, revisionId, overrideStatus }, c) {
      const pr = prOf(pullRequestId);
      if (pr.pullRequestStatus !== "OPEN")
        throw new ApiError("PullRequestAlreadyClosedException", "The pull request is closed.");
      if (revisionId !== pr.revisionId)
        throw new ApiError("RevisionNotCurrentException", "The revision is not current.");
      if (overrideStatus === "OVERRIDE" && pr.override !== null)
        throw new ApiError("OverrideAlreadySetException", "Already overridden.");
      pr.override = overrideStatus === "OVERRIDE" ? c.caller.arn : null;
      touch(pr, "PULL_REQUEST_APPROVAL_RULE_OVERRIDDEN", c.caller.arn);
      return {};
    },
    GetPullRequestOverrideState({ pullRequestId }) {
      const pr = prOf(pullRequestId);
      return {
        overridden: pr.override !== null,
        ...(pr.override ? { overrider: pr.override } : {}),
      };
    },
    GetMergeConflicts({ destinationCommitSpecifier, sourceCommitSpecifier }) {
      return {
        mergeable: true,
        destinationCommitId: destinationCommitSpecifier,
        sourceCommitId: sourceCommitSpecifier,
        conflictMetadataList: [],
      };
    },
    PostCommentForPullRequest: (input, c) => idempotent(input, () => postComment(input, c)),
    PostCommentReply: (input, c) => idempotent(input, () => postReply(input, c)),
    // Only the author may edit (CommentNotCreatedByCallerException); anyone
    // allowed DeleteCommentContent may delete, which keeps the comment, emptied.
    UpdateComment({ commentId, content }, c) {
      const x = comments.find((y) => y.comment.commentId === commentId);
      if (!x) throw new ApiError("CommentDoesNotExistException", "no such comment");
      if (x.comment.deleted) throw new ApiError("CommentDeletedException", "comment is deleted");
      if (x.comment.authorArn !== c.caller.arn)
        throw new ApiError("CommentNotCreatedByCallerException", "not your comment");
      checkSize(content);
      Object.assign(x.comment, { content, lastModifiedDate: now() });
      return { comment: x.comment };
    },
    DeleteCommentContent({ commentId }) {
      const x = comments.find((y) => y.comment.commentId === commentId);
      if (!x) throw new ApiError("CommentDoesNotExistException", "no such comment");
      Object.assign(x.comment, { content: "", deleted: true, lastModifiedDate: now() });
      return { comment: x.comment };
    },
    // One reaction per user and comment, as CodeCommit keeps them; counted on
    // the comment by short code (whether CodeCommit keys them so is a realcheck item).
    PutCommentReaction({ commentId, reactionValue }, c) {
      const parent = comments.find((x) => x.comment.commentId === commentId);
      if (!parent) throw new ApiError("CommentDoesNotExistException", "no such comment");
      const byUser = (reactions[commentId] ??= new Map());
      if (reactionValue) byUser.set(c.caller.arn, reactionValue);
      else byUser.delete(c.caller.arn);
      const counts = {};
      for (const v of byUser.values()) counts[v] = (counts[v] ?? 0) + 1;
      parent.comment.reactionCounts = counts;
      touch(prOf(parent.pullRequestId), "PULL_REQUEST_COMMENT_REACTION", c.caller.arn);
      return {};
    },
    GetCommentReactions({ commentId }) {
      const users = new Map();
      for (const [arn, v] of reactions[commentId] ?? [])
        users.set(v, [...(users.get(v) ?? []), arn]);
      return {
        reactionsForComment: [...users].map(([shortCode, reactionUsers]) => ({
          reaction: { emoji: shortCode, shortCode },
          reactionUsers,
          reactionsFromDeletedUsersCount: 0,
        })),
      };
    },
    GetCommentsForPullRequest({ pullRequestId, repositoryName, afterCommitId }) {
      // As on AWS (realcheck 2026-11-18): a repository name needs the commits with it.
      if (repositoryName && !afterCommitId)
        throw new ApiError(
          "CommitIdRequiredException",
          "A commit ID is required, but no commit ID was specified.",
        );
      const groups = new Map();
      for (const x of comments.filter((y) => y.pullRequestId === String(pullRequestId))) {
        const key = JSON.stringify([x.beforeCommitId, x.afterCommitId, x.location ?? null]);
        if (!groups.has(key))
          groups.set(key, {
            pullRequestId: x.pullRequestId,
            repositoryName: x.repositoryName,
            beforeCommitId: x.beforeCommitId,
            afterCommitId: x.afterCommitId,
            ...(x.location ? { location: x.location } : {}),
            comments: [],
          });
        groups.get(key).comments.push(x.comment);
      }
      return { commentsForPullRequestData: [...groups.values()] };
    },
    DescribePullRequestEvents: ({ pullRequestId }) => ({
      pullRequestEvents: prOf(pullRequestId).events,
    }),
    UpdatePullRequestTitle({ pullRequestId, title }, c) {
      const pr = openPr(pullRequestId);
      pr.title = title;
      touch(pr, "PULL_REQUEST_TITLE_UPDATED", c.caller.arn);
      return { pullRequest: view(pr) };
    },
    UpdatePullRequestDescription({ pullRequestId, description }, c) {
      const pr = openPr(pullRequestId);
      pr.description = description;
      touch(pr, "PULL_REQUEST_DESCRIPTION_UPDATED", c.caller.arn);
      return { pullRequest: view(pr) };
    },
    UpdatePullRequestApprovalState({ pullRequestId, approvalState }, c) {
      const pr = prOf(pullRequestId);
      if (pr.authorArn === c.caller.arn)
        throw new ApiError(
          "PullRequestCannotBeApprovedByAuthorException",
          "The author cannot approve.",
        );
      if (approvalState === "APPROVE") pr.approvals.add(c.caller.arn);
      else pr.approvals.delete(c.caller.arn);
      touch(pr, "PULL_REQUEST_APPROVAL_STATE_CHANGED", c.caller.arn);
      return {};
    },
    UpdatePullRequestStatus({ pullRequestId, pullRequestStatus }, c) {
      const pr = prOf(pullRequestId);
      // CodeCommit's API reference: a closed PR cannot be set back to OPEN.
      if (pr.pullRequestStatus === "CLOSED" && pullRequestStatus === "OPEN")
        throw new ApiError(
          "InvalidPullRequestStatusUpdateException",
          "The only valid update is from OPEN to CLOSED.",
        );
      pr.pullRequestStatus = pullRequestStatus;
      touch(pr, "PULL_REQUEST_STATUS_CHANGED", c.caller.arn);
      return { pullRequest: view(pr) };
    },
    MergePullRequestByFastForward(input, c) {
      const { pr, t, dest } = mergeCheck(input);
      const repo = t.repositoryName;
      const destTip = tip(repo, dest.replace("refs/heads/", ""));
      if (tryGit(repo, ["merge-base", "--is-ancestor", destTip, t.sourceCommit]) === undefined)
        throw new ApiError("ManualMergeRequiredException", "Cannot fast-forward.");
      git(repo, ["update-ref", dest, t.sourceCommit]);
      return finishMerge(pr, c.caller.arn);
    },
    MergePullRequestBySquash(input, c) {
      const { pr, t, dest } = mergeCheck(input);
      const repo = t.repositoryName;
      const destTip = tip(repo, dest.replace("refs/heads/", ""));
      const tree = git(repo, ["merge-tree", "--write-tree", destTip, t.sourceCommit])
        .trim()
        .split("\n")[0];
      // As the caller, like CreateCommit: the machine running the mock may have no git identity (CI).
      const commit = git(repo, [
        "-c",
        `user.name=${c.caller.arn.split("/").pop()}`,
        "-c",
        "user.email=mock@example.com",
        "commit-tree",
        tree,
        "-p",
        destTip,
        "-m",
        pr.title,
      ]).trim();
      git(repo, ["update-ref", dest, commit]);
      return finishMerge(pr, c.caller.arn);
    },
    GetFolder({ repositoryName, commitSpecifier, folderPath }) {
      const commitId = commitOf(repositoryName, commitSpecifier);
      const path = (folderPath ?? "/").replace(/^\/+|\/+$/g, "");
      const spec = `${commitId}:${path}`;
      const kind = tryGit(repositoryName, ["cat-file", "-t", spec]);
      if (kind === "blob")
        throw new ApiError("InvalidPathException", "A path to a folder was expected");
      if (kind !== "tree")
        throw new ApiError("FolderDoesNotExistException", `${folderPath} is not a folder`);
      const out = {
        commitId,
        folderPath: path ? `/${path}` : "/",
        treeId: tryGit(repositoryName, ["rev-parse", spec]),
      };
      Object.assign(out, { subFolders: [], files: [], symbolicLinks: [], subModules: [] });
      for (const line of git(repositoryName, ["ls-tree", spec]).split("\n").filter(Boolean)) {
        const [meta, name] = line.split("\t");
        const [mode, type, id] = meta.split(" ");
        const entry = { absolutePath: path ? `${path}/${name}` : name, relativePath: name };
        if (type === "tree") out.subFolders.push({ ...entry, treeId: id });
        else if (type === "commit") out.subModules.push({ ...entry, commitId: id });
        else if (mode === "120000")
          out.symbolicLinks.push({ ...entry, blobId: id, fileMode: "SYMLINK" });
        else
          out.files.push({
            ...entry,
            blobId: id,
            fileMode: mode === "100755" ? "EXECUTABLE" : "NORMAL",
          });
      }
      return out;
    },
    GetFile({ repositoryName, commitSpecifier, filePath }) {
      const commitId = commitOf(repositoryName, commitSpecifier);
      const spec = `${commitId}:${filePath.replace(/^\/+/, "")}`;
      if (tryGit(repositoryName, ["cat-file", "-t", spec]) !== "blob")
        throw new ApiError("FileDoesNotExistException", `${filePath} does not exist`);
      const content = git(repositoryName, ["cat-file", "blob", spec], "");
      return {
        commitId,
        blobId: tryGit(repositoryName, ["rev-parse", spec]),
        filePath,
        fileMode: "NORMAL",
        fileSize: content.length,
        fileContent: b64(content),
      };
    },
    GetBlob({ repositoryName, blobId }) {
      return { content: b64(git(repositoryName, ["cat-file", "blob", blobId], "")) };
    },
    GetCommit({ repositoryName, commitId }) {
      if (/^[0-9a-f]{7,39}$/i.test(commitId))
        throw new ApiError("InvalidCommitIdException", `${commitId} is not a valid Git object ID`);
      const id = commitOf(repositoryName, commitId);
      const raw = git(repositoryName, ["cat-file", "commit", id]);
      const [head, ...msg] = raw.split("\n\n");
      const field = (k) =>
        head
          .split("\n")
          .filter((l) => l.startsWith(`${k} `))
          .map((l) => l.slice(k.length + 1));
      return {
        commit: {
          commitId: id,
          treeId: field("tree")[0],
          parents: field("parent"),
          message: msg.join("\n\n"),
          author: person(field("author")[0]),
          committer: person(field("committer")[0]),
        },
      };
    },
    GetDifferences({ repositoryName, beforeCommitSpecifier, afterCommitSpecifier }) {
      const after = commitOf(repositoryName, afterCommitSpecifier);
      const before = beforeCommitSpecifier
        ? commitOf(repositoryName, beforeCommitSpecifier)
        : undefined;
      const args = before
        ? ["diff-tree", "-r", "--no-renames", before, after]
        : ["ls-tree", "-r", after];
      const differences = git(repositoryName, args)
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [meta, path] = line.split("\t");
          if (!before)
            return {
              afterBlob: { blobId: meta.split(" ")[2], path, mode: "100644" },
              changeType: "A",
            };
          const [, , beforeId, afterId, change] = meta.split(" ");
          const blob = (id) => ({ blobId: id, path, mode: "100644" });
          return {
            ...(change !== "A" ? { beforeBlob: blob(beforeId) } : {}),
            ...(change !== "D" ? { afterBlob: blob(afterId) } : {}),
            changeType: change,
          };
        });
      return { differences };
    },
  };

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => {
      body += d;
    });
    req.on("end", () => {
      const auth = req.headers.authorization ?? "";
      const [, key, region] = /Credential=([^/]+)\/\d+\/([^/]+)\//.exec(auth) ?? [];
      const caller = callers[key];
      const target = String(req.headers["x-amz-target"] ?? "");
      if (!target) {
        // STS (query protocol): only GetCallerIdentity, answered from the users table.
        res.writeHead(caller ? 200 : 403, { "content-type": "text/xml" });
        res.end(caller ? stsIdentity(caller) : STS_DENIED);
        return;
      }
      const [prefix, op] = target.split(".");
      const service = prefix.startsWith("CodeBuild")
        ? "codebuild"
        : prefix.startsWith("CodePipeline")
          ? "codepipeline"
          : "codecommit";
      try {
        if (!caller)
          throw new ApiError(
            "UnrecognizedClientException",
            "The security token included in the request is invalid.",
          );
        const input = JSON.parse(body || "{}");
        if (caller.limited)
          throw new ApiError(
            "AccessDeniedException",
            `User: ${caller.arn} is not authorized to perform: ${service}:${op} on resource: arn:aws:${service}:${region}:${ACCOUNT}:${input.repositoryName ?? "*"} because no identity-based policy allows the ${service}:${op} action`,
          );
        const handler = ops[op];
        if (!handler)
          throw new ApiError("UnknownOperationException", `mock does not implement ${op}`);
        sendJson(res, 200, handler(input, { caller, region }));
      } catch (error) {
        if (error instanceof ApiError)
          sendJson(res, 400, { __type: error.name, message: error.message });
        else
          sendJson(res, 500, { __type: "InternalFailure", message: String(error?.stack ?? error) });
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => server.close(),
        /** Dates what is created from now on this many seconds in the past. */
        setLag: (seconds) => {
          lag = seconds;
        },
      });
    });
  });
}

function newComment(content, authorArn) {
  return {
    commentId: randomUUID(),
    content,
    authorArn,
    creationDate: now(),
    lastModifiedDate: now(),
    deleted: false,
    callerReactions: [],
    reactionCounts: {},
  };
}
