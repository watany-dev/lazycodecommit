# IAM permissions

lazycc calls the CodeCommit API with your credentials, so each feature needs
the actions it calls. Reading needs only read actions; each write is a
separate action you can leave out. Action names below drop the
`codecommit:` prefix.

This list was compiled from the API calls in the source, not yet checked
against a real account. If a command fails with `Access denied: ...`, the
message names the refused action.

`sts:GetCallerIdentity` (used to find your own ARN for the inbox) needs no
permission.

## Per command

| Command | Actions |
| --- | --- |
| `lazycc`, `lazycc status` | `ListPullRequests`, `GetPullRequest`, `GetPullRequestApprovalStates`, `EvaluatePullRequestApprovalRules`, `GetMergeConflicts`; the repository picker adds `ListRepositories` |
| `pr list` | `ListPullRequests`, `GetPullRequest` |
| `pr view` and the review screen (reading) | `ListPullRequests` (without an id), `GetPullRequest`, `GetCommit`, `GetDifferences`, `GetBlob`, `GetCommentsForPullRequest`, `GetCommentReactions`, `DescribePullRequestEvents`, `GetPullRequestApprovalStates`, `EvaluatePullRequestApprovalRules`, `GetMergeConflicts`, and `GetPullRequestOverrideState` when the rules are overridden; inside a clone, `GitPull` to fetch the PR's branches |
| `pr diff` | `GetPullRequest` (`ListPullRequests` without an id); `GetDifferences`, `GetBlob` outside a clone, or when the clone lacks the PR's commits |
| `pr status` | `ListPullRequests`, `GetPullRequest`, `GetPullRequestApprovalStates`, `EvaluatePullRequestApprovalRules`, `GetMergeConflicts`; `GetPullRequestOverrideState` when the rules are overridden (without it, the name of who overrode is left out) |
| `pr create` | `GetRepository` (without `--base`), `ListPullRequests`, `GetPullRequest`, `CreatePullRequest`; `GitPush` when it pushes; `GetBranch` outside a clone, or when the branch has no local copy |
| `pr checkout` | `GetPullRequest`, `GitPull` |
| `pr view --comments` | `pr view`'s, and `GetCommentsForPullRequest` |
| `pr comment` | `GetPullRequest` (`ListPullRequests` without an id), `PostCommentForPullRequest`; with `--reply-to`, `--edit` or `--delete`, `GetCommentsForPullRequest` and one of `PostCommentReply`, `UpdateComment`, `DeleteCommentContent` |
| `pr drafts` | `GetPullRequest` (`ListPullRequests` without an id); `--submit` adds `GetDifferences`, `GetBlob` (outside a clone, or when git cannot read them), `PostCommentForPullRequest`, `PostCommentReply` |
| `pr approve` | `GetPullRequest` (`ListPullRequests` without an id), `UpdatePullRequestApprovalState` |
| `pr override` | `GetPullRequest` (`ListPullRequests` without an id), `EvaluatePullRequestApprovalRules`, `OverridePullRequestApprovalRules` |
| `pr merge` | `GetPullRequest` (`ListPullRequests` without an id), one of `MergePullRequestByFastForward`, `MergePullRequestBySquash`, `MergePullRequestByThreeWay` |
| `pr close` | `GetPullRequest` (`ListPullRequests` without an id), `UpdatePullRequestStatus` |
| `pr reopen`, and `x` on a closed PR in the review screen | `GetPullRequest`, `ListPullRequests`, `GetBranch`, `CreatePullRequest` |
| `pr edit` | `GetPullRequest` (`ListPullRequests` without an id), `UpdatePullRequestTitle`, `UpdatePullRequestDescription` |
| `branch` | `GetRepository`, `ListBranches`, `GetBranch`, `ListPullRequests`, `GetPullRequest`, `EvaluatePullRequestApprovalRules`; `DeleteBranch` to delete; `R` runs `git fetch`, which needs `GitPull` |
| `branch delete` | `GetRepository`, `GetBranch`, `ListPullRequests`, `GetPullRequest`, `DeleteBranch` |
| `browse` | `GetFolder`, `GetFile`, `ListBranches` (the `b` ref picker), `GetRepository` (without `--ref`) |
| `clone` | `GetRepository`, `GitPull` |
| `issue list`, `issue view` | `GetBranch`, `GetFolder`, `GetFile` |
| `issue create`, `issue comment`, `issue close`, `issue reopen` | `GetBranch`, `GetFolder`, `GetFile`, `CreateCommit`; `GetRepository` and `CreateBranch` when the issue branch does not exist yet. `issue create` and `issue comment` also call `sts:GetCallerIdentity` for the author |
| CI results in `pr view`, `pr status`, the review screen and the home screen, only for repositories listed under `ci` in the config | `codebuild:ListBuildsForProject`, `codebuild:BatchGetBuilds`, `codepipeline:ListPipelineExecutions`. The result is informational; see [CI results](configuration.md#ci-results) for who can influence it |
| Review screen (writing) | `PostCommentForPullRequest`, `PostCommentReply`, `UpdateComment`, `DeleteCommentContent`, `PutCommentReaction`, `UpdatePullRequestApprovalState`, `OverridePullRequestApprovalRules`, `UpdatePullRequestStatus`, `MergePullRequestByFastForward`, `MergePullRequestBySquash`, `MergePullRequestByThreeWay` |

## Example: read only

Everything except writing: the inbox, lists, the review screen, the branch
table, browse, checkout and clone.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "codecommit:ListRepositories",
        "codecommit:GetRepository",
        "codecommit:ListBranches",
        "codecommit:GetBranch",
        "codecommit:ListPullRequests",
        "codecommit:GetPullRequest",
        "codecommit:GetPullRequestApprovalStates",
        "codecommit:EvaluatePullRequestApprovalRules",
        "codecommit:GetMergeConflicts",
        "codecommit:GetCommit",
        "codecommit:GetDifferences",
        "codecommit:GetBlob",
        "codecommit:GetFolder",
        "codecommit:GetFile",
        "codecommit:GetCommentsForPullRequest",
        "codecommit:GetCommentReactions",
        "codecommit:DescribePullRequestEvents",
        "codecommit:GitPull"
      ],
      "Resource": "*"
    }
  ]
}
```

## Example: daily use

Add these to the read-only actions to create and edit PRs, comment, review and merge.
Leave out what you do not want lazycc to do.

```json
{
  "Effect": "Allow",
  "Action": [
    "codecommit:GitPush",
    "codecommit:CreatePullRequest",
    "codecommit:PostCommentForPullRequest",
    "codecommit:PostCommentReply",
    "codecommit:UpdateComment",
    "codecommit:DeleteCommentContent",
    "codecommit:PutCommentReaction",
    "codecommit:UpdatePullRequestApprovalState",
    "codecommit:OverridePullRequestApprovalRules",
    "codecommit:UpdatePullRequestStatus",
    "codecommit:UpdatePullRequestTitle",
    "codecommit:UpdatePullRequestDescription",
    "codecommit:MergePullRequestByFastForward",
    "codecommit:MergePullRequestBySquash",
    "codecommit:MergePullRequestByThreeWay",
    "codecommit:DeleteBranch"
  ],
  "Resource": "*"
}
```

`"Resource": "*"` is the simplest; you can narrow it to repository ARNs
(`arn:aws:codecommit:<region>:<account>:<repo>`), except for
`ListRepositories`, which needs `*`.
