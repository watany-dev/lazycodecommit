import { CodeCommitClient } from "@aws-sdk/client-codecommit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { wasNotSent } from "./errors.js";
import { createReviewApi } from "./review.js";

const mockSend = vi.fn();

const mockClient = {
  send: mockSend,
} as any;

const {
  closePullRequest,
  deleteComment,
  evaluateApprovalRules,
  getAllDifferences,
  getApprovalStates,
  getBlobContent,
  getComments,
  getCommitsForPR,
  getLastActivityDate,
  getMergeConflicts,
  getPullRequestActivity,
  getPullRequestDetail,
  getReactionsForComments,
  listPullRequests,
  mergePullRequest,
  overrideApprovalRules,
  getOverrideState,
  postComment,
  postCommentReply,
  putReaction,
  updateApprovalState,
  updateComment,
} = createReviewApi(mockClient);

beforeEach(() => {
  mockSend.mockReset();
});

describe("listPullRequests", () => {
  it("returns pull request summaries with OPEN status", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestIds: ["42"],
      nextToken: undefined,
    });
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "42",
        title: "fix: login timeout",
        authorArn: "arn:aws:iam::123456789012:user/watany",
        pullRequestStatus: "OPEN",
        creationDate: new Date("2026-02-13T10:00:00Z"),
      },
    });
    const result = await listPullRequests("my-service");
    expect(result.pullRequests).toHaveLength(1);
    expect(result.pullRequests[0]!.title).toBe("fix: login timeout");
    expect(result.pullRequests[0]!.status).toBe("OPEN");
  });

  it("returns MERGED status when mergeMetadata.isMerged is true", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestIds: ["40"],
      nextToken: undefined,
    });
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "40",
        title: "feat: auth",
        authorArn: "arn:aws:iam::123456789012:user/watany",
        pullRequestStatus: "CLOSED",
        creationDate: new Date("2026-02-11T10:00:00Z"),
        pullRequestTargets: [
          {
            mergeMetadata: {
              isMerged: true,
              mergedBy: "arn:aws:iam::123456789012:user/taro",
              mergeCommitId: "abc123",
              mergeOption: "SQUASH_MERGE",
            },
          },
        ],
      },
    });
    const result = await listPullRequests("my-service");
    expect(result.pullRequests).toHaveLength(1);
    expect(result.pullRequests[0]!.status).toBe("MERGED");
  });

  it("passes pullRequestStatus OPEN to API by default", async () => {
    mockSend.mockResolvedValueOnce({ pullRequestIds: [], nextToken: undefined });
    await listPullRequests("my-service");
    const sentCommand = mockSend.mock.calls[0]![0];
    expect(sentCommand.input.pullRequestStatus).toBe("OPEN");
  });

  it("passes pullRequestStatus CLOSED to API when specified", async () => {
    mockSend.mockResolvedValueOnce({ pullRequestIds: [], nextToken: undefined });
    await listPullRequests("my-service", undefined, "CLOSED");
    const sentCommand = mockSend.mock.calls[0]![0];
    expect(sentCommand.input.pullRequestStatus).toBe("CLOSED");
  });

  it("passes pullRequestStatus OPEN to API when specified", async () => {
    mockSend.mockResolvedValueOnce({ pullRequestIds: [], nextToken: undefined });
    await listPullRequests("my-service", undefined, "OPEN");
    const sentCommand = mockSend.mock.calls[0]![0];
    expect(sentCommand.input.pullRequestStatus).toBe("OPEN");
  });

  it("returns nextToken when API provides one", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestIds: [],
      nextToken: "next-page-token",
    });
    const result = await listPullRequests("my-service");
    expect(result.nextToken).toBe("next-page-token");
  });

  it("returns no nextToken on last page", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestIds: [],
      nextToken: undefined,
    });
    const result = await listPullRequests("my-service");
    expect(result.nextToken).toBeUndefined();
  });

  it("returns CLOSED status when mergeMetadata.isMerged is false", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestIds: ["35"],
      nextToken: undefined,
    });
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "35",
        title: "fix: typos",
        authorArn: "arn:aws:iam::123456789012:user/hanako",
        pullRequestStatus: "CLOSED",
        creationDate: new Date("2026-02-09T10:00:00Z"),
        pullRequestTargets: [
          {
            mergeMetadata: {
              isMerged: false,
            },
          },
        ],
      },
    });
    const result = await listPullRequests("my-service");
    expect(result.pullRequests).toHaveLength(1);
    expect(result.pullRequests[0]!.status).toBe("CLOSED");
  });

  it("limits GetPullRequest concurrency to 10 workers", async () => {
    let activeCalls = 0;
    let maxConcurrent = 0;
    const ids = Array.from({ length: 25 }, (_, i) => String(i));
    let listed = false;

    mockSend.mockImplementation(() => {
      if (!listed) {
        listed = true;
        return Promise.resolve({ pullRequestIds: ids });
      }
      return new Promise((resolve) => {
        activeCalls++;
        maxConcurrent = Math.max(maxConcurrent, activeCalls);
        setTimeout(() => {
          activeCalls--;
          resolve({
            pullRequest: {
              pullRequestId: "1",
              title: "pr",
              authorArn: "arn:aws:iam::1:user/a",
              pullRequestStatus: "OPEN",
              creationDate: new Date(),
            },
          });
        }, 10);
      });
    });

    await listPullRequests("my-service");
    expect(maxConcurrent).toBe(10);
  });
});

describe("getLastActivityDate", () => {
  it("reads the PR alone and returns its lastActivityDate", async () => {
    const at = new Date("2026-12-01T10:00:00Z");
    mockSend.mockResolvedValueOnce({ pullRequest: { pullRequestId: "42", lastActivityDate: at } });
    expect(await getLastActivityDate("42")).toEqual(at);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0]![0].input).toEqual({ pullRequestId: "42" });
  });

  it("returns undefined when the PR has none", async () => {
    mockSend.mockResolvedValueOnce({});
    expect(await getLastActivityDate("42")).toBeUndefined();
  });
});

describe("getPullRequestDetail", () => {
  it("fetches pull request with differences and comments", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "42",
        title: "fix: login timeout",
        pullRequestTargets: [
          {
            sourceCommit: "abc123",
            destinationCommit: "def456",
          },
        ],
      },
    });
    mockSend.mockResolvedValueOnce({
      differences: [
        {
          beforeBlob: { blobId: "b1", path: "src/auth.ts" },
          afterBlob: { blobId: "b2", path: "src/auth.ts" },
        },
      ],
    });
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          comments: [
            {
              authorArn: "arn:aws:iam::123456789012:user/taro",
              content: "LGTM",
            },
          ],
        },
      ],
    });

    const detail = await getPullRequestDetail("42", "my-service");
    expect(detail.pullRequest.title).toBe("fix: login timeout");
    expect(detail.differences).toHaveLength(1);
    expect(detail.commentThreads).toHaveLength(1);
    expect(detail.commentThreads[0]!.location).toBeNull();
    expect(detail.commentThreads[0]!.comments[0]!.content).toBe("LGTM");
  });

  it("reads every revision's comments and marks inline ones from an older source tip", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "42",
        title: "fix: login timeout",
        pullRequestTargets: [{ sourceCommit: "abc123", destinationCommit: "def456" }],
      },
    });
    mockSend.mockResolvedValueOnce({ differences: [] });
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          afterCommitId: "older",
          beforeCommitId: "def456",
          location: { filePath: "a.ts", filePosition: 1, relativeFileVersion: "AFTER" },
          comments: [{ commentId: "c1" }],
        },
      ],
    });

    const detail = await getPullRequestDetail("42", "my-service");

    // Third call is GetCommentsForPullRequestCommand
    expect(mockSend.mock.calls[2]![0].input).toEqual({ pullRequestId: "42" });
    expect(detail.commentThreads[0]!.outdated).toBe(true);
  });
});

describe("listPullRequests edge cases", () => {
  it("returns empty array when no PR IDs", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestIds: undefined,
      nextToken: undefined,
    });
    const result = await listPullRequests("my-service");
    expect(result.pullRequests).toHaveLength(0);
  });

  it("handles PR without full data", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestIds: ["99"],
      nextToken: "token123",
    });
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: undefined,
        title: undefined,
        authorArn: undefined,
        creationDate: undefined,
      },
    });
    const result = await listPullRequests("my-service");
    expect(result.pullRequests).toHaveLength(1);
    expect(result.pullRequests[0]!.title).toBe("(no title)");
    expect(result.pullRequests[0]!.status).toBe("OPEN");
    expect(result.pullRequests[0]!.pullRequestId).toBe("99");
    expect(result.pullRequests[0]!.authorArn).toBe("unknown");
    expect(result.pullRequests[0]!.creationDate).toBeInstanceOf(Date);
    expect(result.nextToken).toBe("token123");
  });

  it("skips when pullRequest is undefined in response", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestIds: ["99"],
      nextToken: undefined,
    });
    mockSend.mockResolvedValueOnce({
      pullRequest: undefined,
    });
    const result = await listPullRequests("my-service");
    expect(result.pullRequests).toHaveLength(0);
  });
});

describe("getPullRequestDetail edge cases", () => {
  it("throws when pullRequest is missing from response", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequest: undefined,
    });
    await expect(getPullRequestDetail("42", "my-service")).rejects.toThrow(
      "Pull request 42 not found.",
    );
  });

  it("handles pull request without targets", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "42",
        title: "fix: something",
        pullRequestTargets: [],
      },
    });
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [],
    });

    const detail = await getPullRequestDetail("42", "my-service");
    expect(detail.differences).toHaveLength(0);
    expect(detail.commentThreads).toHaveLength(0);
  });

  it("handles undefined differences in response", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "42",
        pullRequestTargets: [
          {
            sourceCommit: "abc",
            destinationCommit: "def",
          },
        ],
      },
    });
    mockSend.mockResolvedValueOnce({
      differences: undefined,
    });
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [],
    });

    const detail = await getPullRequestDetail("42", "my-service");
    expect(detail.differences).toHaveLength(0);
  });

  it("reads no differences for a target missing one of its commits", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequest: { pullRequestId: "42", pullRequestTargets: [{ sourceCommit: "s" }] },
    });
    mockSend.mockResolvedValueOnce({ commentsForPullRequestData: [] });
    const detail = await getPullRequestDetail("42", "my-service");
    expect(detail.differences).toEqual([]);
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it("handles empty comments data", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "42",
        pullRequestTargets: [],
      },
    });
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: undefined,
    });

    const detail = await getPullRequestDetail("42", "my-service");
    expect(detail.commentThreads).toHaveLength(0);
  });

  it("handles thread with no comments", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "42",
        pullRequestTargets: [],
      },
    });
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [{ comments: undefined }],
    });

    const detail = await getPullRequestDetail("42", "my-service");
    expect(detail.commentThreads).toHaveLength(0);
  });

  it("defaults filePosition and relativeFileVersion in getPullRequestDetail", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "42",
        pullRequestTargets: [],
      },
    });
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          location: {
            filePath: "src/x.ts",
            filePosition: undefined,
            relativeFileVersion: undefined,
          },
          comments: [{ commentId: "c1", content: "test" }],
        },
      ],
    });

    const detail = await getPullRequestDetail("42", "my-service");
    expect(detail.commentThreads[0]!.location).toEqual({
      filePath: "src/x.ts",
      filePosition: 0,
      relativeFileVersion: "AFTER",
    });
  });

  it("paginates GetDifferences when NextToken is present", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "42",
        pullRequestTargets: [
          {
            sourceCommit: "abc",
            destinationCommit: "def",
          },
        ],
      },
    });
    // First page of differences (call #2)
    mockSend.mockResolvedValueOnce({
      differences: [{ beforeBlob: { blobId: "b1" }, afterBlob: { blobId: "b2" } }],
      NextToken: "page2",
    });
    // Comments (call #3, interleaved due to Promise.all)
    mockSend.mockResolvedValueOnce({ commentsForPullRequestData: [] });
    // Second page of differences (call #4)
    mockSend.mockResolvedValueOnce({
      differences: [{ beforeBlob: { blobId: "b3" }, afterBlob: { blobId: "b4" } }],
      NextToken: undefined,
    });

    const detail = await getPullRequestDetail("42", "my-service");
    expect(detail.differences).toHaveLength(2);
  });

  it("preserves inline comment location in threads", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequest: {
        pullRequestId: "42",
        pullRequestTargets: [],
      },
    });
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          location: {
            filePath: "src/index.ts",
            filePosition: 5,
            relativeFileVersion: "BEFORE",
          },
          comments: [{ commentId: "c1", content: "fix this" }],
        },
      ],
    });

    const detail = await getPullRequestDetail("42", "my-service");
    expect(detail.commentThreads).toHaveLength(1);
    expect(detail.commentThreads[0]!.location).toEqual({
      filePath: "src/index.ts",
      filePosition: 5,
      relativeFileVersion: "BEFORE",
    });
  });
});

describe("postComment", () => {
  it("posts a comment and returns the result", async () => {
    const mockComment = {
      commentId: "comment-1",
      content: "Looks good!",
      authorArn: "arn:aws:iam::123456789012:user/watany",
      creationDate: new Date("2026-02-13T12:00:00Z"),
    };
    mockSend.mockResolvedValueOnce({ comment: mockComment });

    const result = await postComment({
      pullRequestId: "42",
      repositoryName: "my-service",
      beforeCommitId: "def456",
      afterCommitId: "abc123",
      content: "Looks good!",
    });

    expect(result).toEqual(mockComment);
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          pullRequestId: "42",
          repositoryName: "my-service",
          beforeCommitId: "def456",
          afterCommitId: "abc123",
          content: "Looks good!",
        },
      }),
    );
  });

  it("posts a comment with location parameter", async () => {
    const mockComment = {
      commentId: "comment-2",
      content: "Fix this line",
      authorArn: "arn:aws:iam::123456789012:user/watany",
    };
    mockSend.mockResolvedValueOnce({ comment: mockComment });

    const result = await postComment({
      pullRequestId: "42",
      repositoryName: "my-service",
      beforeCommitId: "def456",
      afterCommitId: "abc123",
      content: "Fix this line",
      location: {
        filePath: "src/auth.ts",
        filePosition: 10,
        relativeFileVersion: "AFTER",
      },
    });

    expect(result).toEqual(mockComment);
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          pullRequestId: "42",
          repositoryName: "my-service",
          beforeCommitId: "def456",
          afterCommitId: "abc123",
          content: "Fix this line",
          location: {
            filePath: "src/auth.ts",
            filePosition: 10,
            relativeFileVersion: "AFTER",
          },
        },
      }),
    );
  });

  it("posts a comment without location (general comment)", async () => {
    const mockComment = {
      commentId: "comment-3",
      content: "General",
    };
    mockSend.mockResolvedValueOnce({ comment: mockComment });

    await postComment({
      pullRequestId: "42",
      repositoryName: "my-service",
      beforeCommitId: "def456",
      afterCommitId: "abc123",
      content: "General",
    });

    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          pullRequestId: "42",
          repositoryName: "my-service",
          beforeCommitId: "def456",
          afterCommitId: "abc123",
          content: "General",
          location: undefined,
        },
      }),
    );
  });

  it("passes the client request token so a retry does not post twice", async () => {
    mockSend.mockResolvedValueOnce({ comment: { commentId: "c" } });
    await postComment({
      pullRequestId: "42",
      repositoryName: "my-service",
      beforeCommitId: "def456",
      afterCommitId: "abc123",
      content: "x",
      clientRequestToken: "tok-1",
    });
    expect(mockSend.mock.calls[0]![0].input.clientRequestToken).toBe("tok-1");
  });

  it("propagates API errors", async () => {
    const error = new Error("Access denied");
    error.name = "AccessDeniedException";
    mockSend.mockRejectedValueOnce(error);

    await expect(
      postComment({
        pullRequestId: "42",
        repositoryName: "my-service",
        beforeCommitId: "def456",
        afterCommitId: "abc123",
        content: "test",
      }),
    ).rejects.toThrow("Access denied");
  });

  it("throws when API returns empty comment", async () => {
    mockSend.mockResolvedValueOnce({ comment: undefined });

    await expect(
      postComment({
        pullRequestId: "42",
        repositoryName: "my-service",
        beforeCommitId: "def456",
        afterCommitId: "abc123",
        content: "test",
      }),
    ).rejects.toThrow("Empty comment response from CodeCommit API.");
  });
});

describe("posting: what was never sent", () => {
  const params = {
    pullRequestId: "42",
    repositoryName: "my-service",
    beforeCommitId: "def456",
    afterCommitId: "abc123",
    content: "test",
  };
  const fakeCreds = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };

  it("marks an error raised before the request leaves, such as no region", async () => {
    const client = new CodeCommitClient({
      credentials: fakeCreds,
      region: async () => {
        throw new Error("Region is missing");
      },
    });
    const err = await createReviewApi(client)
      .postComment(params)
      .catch((e: unknown) => e);
    expect(wasNotSent(err)).toBe(true);
    const reply = await createReviewApi(client)
      .postCommentReply({ inReplyTo: "c1", content: "x" })
      .catch((e: unknown) => e);
    expect(wasNotSent(reply)).toBe(true);
  });

  it("does not mark an error from the request itself, which may have landed", async () => {
    const client = new CodeCommitClient({
      region: "us-east-1",
      credentials: fakeCreds,
      maxAttempts: 1,
      requestHandler: {
        handle: async () => {
          throw Object.assign(new Error("socket hang up"), { name: "ECONNRESET" });
        },
      },
    });
    const err = await createReviewApi(client)
      .postComment(params)
      .catch((e: unknown) => e);
    expect((err as Error).message).toBe("socket hang up");
    expect(wasNotSent(err)).toBe(false);
  });
});

/** An hour of 2026-02-14, for comment dates. */
const at = (h: number) => new Date(`2026-02-14T${String(h).padStart(2, "0")}:00:00Z`);

/** One CommentsForPullRequest group, written with `afterCommitId` as the source tip. */
function writtenOn(afterCommitId: string, filePath?: string) {
  return {
    afterCommitId,
    beforeCommitId: "base",
    ...(filePath ? { location: { filePath, filePosition: 1, relativeFileVersion: "AFTER" } } : {}),
    comments: [{ commentId: `${afterCommitId}-${filePath ?? "general"}` }],
  };
}

describe("getComments", () => {
  it("returns comment threads from API response", async () => {
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          comments: [
            {
              commentId: "comment-1",
              content: "First comment",
              authorArn: "arn:aws:iam::123456789012:user/alice",
              creationDate: new Date("2026-02-13T10:00:00Z"),
            },
            {
              commentId: "comment-2",
              content: "Second comment",
              authorArn: "arn:aws:iam::123456789012:user/bob",
              creationDate: new Date("2026-02-13T11:00:00Z"),
            },
          ],
        },
      ],
    });

    // Two general comments, neither a reply: two threads, not one with a reply.
    const threads = await getComments("42");
    expect(threads).toHaveLength(2);
    expect(threads.map((t) => t.location)).toEqual([null, null]);
    expect(threads.map((t) => t.comments.map((c) => c.content))).toEqual([
      ["First comment"],
      ["Second comment"],
    ]);
  });

  it("handles empty comments data", async () => {
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: undefined,
    });

    const threads = await getComments("42");
    expect(threads).toHaveLength(0);
  });

  it("handles thread with no comments", async () => {
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [{ comments: undefined }],
    });

    const threads = await getComments("42");
    expect(threads).toHaveLength(0);
  });

  it("returns location for inline comment threads", async () => {
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          location: {
            filePath: "src/auth.ts",
            filePosition: 10,
            relativeFileVersion: "AFTER",
          },
          comments: [{ commentId: "c1", content: "inline comment" }],
        },
        {
          comments: [{ commentId: "c2", content: "general comment" }],
        },
      ],
    });

    const threads = await getComments("42");
    expect(threads).toHaveLength(2);
    expect(threads[0]!.location).toEqual({
      filePath: "src/auth.ts",
      filePosition: 10,
      relativeFileVersion: "AFTER",
    });
    expect(threads[1]!.location).toBeNull();
  });

  it("defaults filePosition and relativeFileVersion when missing", async () => {
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          location: {
            filePath: "src/app.ts",
            filePosition: undefined,
            relativeFileVersion: undefined,
          },
          comments: [{ commentId: "c1", content: "inline" }],
        },
      ],
    });

    const threads = await getComments("42");
    expect(threads).toHaveLength(1);
    expect(threads[0]!.location).toEqual({
      filePath: "src/app.ts",
      filePosition: 0,
      relativeFileVersion: "AFTER",
    });
  });

  it("paginates when nextToken is present", async () => {
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [{ comments: [{ commentId: "c1", content: "first page" }] }],
      nextToken: "page2",
    });
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [{ comments: [{ commentId: "c2", content: "second page" }] }],
      nextToken: undefined,
    });

    const threads = await getComments("42");
    expect(threads).toHaveLength(2);
    expect(threads[0]!.comments[0]!.content).toBe("first page");
    expect(threads[1]!.comments[0]!.content).toBe("second page");
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it("treats location without filePath as general comment", async () => {
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          location: { filePath: undefined, filePosition: 5 },
          comments: [{ commentId: "c1", content: "comment" }],
        },
      ],
    });

    const threads = await getComments("42");
    expect(threads).toHaveLength(1);
    expect(threads[0]!.location).toBeNull();
  });

  it("asks for every revision's comments: the commit filter hides those from before a push", async () => {
    mockSend.mockResolvedValueOnce({ commentsForPullRequestData: [] });

    await getComments("42", "tip");

    // repositoryName without commit ids is refused (CommitIdRequiredException).
    expect(mockSend.mock.calls[0]![0]!.input).toEqual({ pullRequestId: "42" });
  });

  it("marks inline threads written on another source tip as outdated", async () => {
    mockSend.mockResolvedValue({
      commentsForPullRequestData: [
        writtenOn("tip", "a.ts"),
        writtenOn("old", "a.ts"),
        writtenOn("old"),
      ],
    });

    const threads = await getComments("42", "tip");
    expect(threads.map((t) => [t.comments[0]!.commentId, t.outdated ?? false])).toEqual([
      ["tip-a.ts", false],
      ["old-a.ts", true],
      ["old-general", false],
    ]);
    // Without the current tip nothing can be called outdated.
    expect((await getComments("42")).some((t) => t.outdated)).toBe(false);
    expect(threads[0]).not.toHaveProperty("outdated");
  });

  it("sorts comments so root comment comes before replies", async () => {
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          comments: [
            {
              commentId: "reply-1",
              inReplyTo: "root-1",
              content: "This is a reply",
              authorArn: "arn:aws:iam::123456789012:user/bob",
            },
            {
              commentId: "root-1",
              content: "This is the root comment",
              authorArn: "arn:aws:iam::123456789012:user/alice",
            },
          ],
        },
      ],
    });

    const threads = await getComments("42");
    expect(threads).toHaveLength(1);
    expect(threads[0]!.comments[0]!.commentId).toBe("root-1");
    expect(threads[0]!.comments[0]!.inReplyTo).toBeUndefined();
    expect(threads[0]!.comments[1]!.commentId).toBe("reply-1");
    expect(threads[0]!.comments[1]!.inReplyTo).toBe("root-1");
  });

  it("splits two comments on one line, each with its replies, into two threads", async () => {
    // CodeCommit groups comments by location and commits, not by thread.
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          location: { filePath: "a.ts", filePosition: 3, relativeFileVersion: "AFTER" },
          comments: [
            { commentId: "r1", content: "first", creationDate: at(1) },
            { commentId: "r2", content: "second", creationDate: at(2) },
            { commentId: "x2", inReplyTo: "r2", creationDate: at(3) },
            { commentId: "x1", inReplyTo: "r1", creationDate: at(4) },
            { commentId: "y1", inReplyTo: "x1", creationDate: at(5) },
          ],
        },
      ],
    });

    const threads = await getComments("42");
    expect(threads.map((t) => t.comments.map((c) => c.commentId))).toEqual([
      ["r1", "x1", "y1"],
      ["r2", "x2"],
    ]);
    expect(threads.every((t) => t.location?.filePosition === 3)).toBe(true);
  });

  it("keeps a thread whole when its replies come on the next page", async () => {
    // A page holds up to maxResults comments, so one line's comments can be split.
    const line = { filePath: "a.ts", filePosition: 3, relativeFileVersion: "AFTER" };
    mockSend
      .mockResolvedValueOnce({
        commentsForPullRequestData: [
          {
            beforeCommitId: "d",
            afterCommitId: "s",
            location: line,
            comments: [{ commentId: "r1" }],
          },
        ],
        nextToken: "t",
      })
      .mockResolvedValueOnce({
        commentsForPullRequestData: [
          {
            beforeCommitId: "d",
            afterCommitId: "s",
            location: line,
            comments: [{ commentId: "x1", inReplyTo: "r1", creationDate: at(1) }],
          },
        ],
      });

    const threads = await getComments("42");
    expect(threads.map((t) => t.comments.map((c) => c.commentId))).toEqual([["r1", "x1"]]);
  });

  it("sorts replies by creationDate within a thread", async () => {
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          comments: [
            {
              commentId: "reply-2",
              inReplyTo: "root-1",
              content: "Second reply",
              creationDate: new Date("2026-02-14T12:00:00Z"),
            },
            {
              commentId: "root-1",
              content: "Root",
              creationDate: new Date("2026-02-14T10:00:00Z"),
            },
            {
              commentId: "reply-1",
              inReplyTo: "root-1",
              content: "First reply",
              creationDate: new Date("2026-02-14T11:00:00Z"),
            },
          ],
        },
      ],
    });

    const threads = await getComments("42");
    expect(threads[0]!.comments[0]!.commentId).toBe("root-1");
    expect(threads[0]!.comments[1]!.commentId).toBe("reply-1");
    expect(threads[0]!.comments[2]!.commentId).toBe("reply-2");
  });

  it("handles replies with missing creationDate during sort", async () => {
    mockSend.mockResolvedValueOnce({
      commentsForPullRequestData: [
        {
          comments: [
            {
              commentId: "reply-2",
              inReplyTo: "root-1",
              content: "Has date",
              creationDate: new Date("2026-02-14T12:00:00Z"),
            },
            {
              commentId: "root-1",
              content: "Root",
            },
            {
              commentId: "reply-1",
              inReplyTo: "root-1",
              content: "No date",
            },
            {
              commentId: "reply-3",
              inReplyTo: "root-1",
              content: "Also no date",
            },
          ],
        },
      ],
    });

    const threads = await getComments("42");
    expect(threads[0]!.comments[0]!.commentId).toBe("root-1");
    // Replies without creationDate (epoch 0) come before those with dates
    expect(threads[0]!.comments[1]!.commentId).toBe("reply-1");
    expect(threads[0]!.comments[2]!.commentId).toBe("reply-3");
    expect(threads[0]!.comments[3]!.commentId).toBe("reply-2");
  });
});

describe("postCommentReply", () => {
  it("posts a reply with inReplyTo and content", async () => {
    const mockReply = {
      commentId: "reply-1",
      content: "Will fix in next PR",
      authorArn: "arn:aws:iam::123456789012:user/watany",
      inReplyTo: "comment-1",
    };
    mockSend.mockResolvedValueOnce({ comment: mockReply });

    const result = await postCommentReply({
      inReplyTo: "comment-1",
      content: "Will fix in next PR",
    });

    expect(result).toEqual(mockReply);
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          inReplyTo: "comment-1",
          content: "Will fix in next PR",
        },
      }),
    );
  });

  it("passes the client request token", async () => {
    mockSend.mockResolvedValueOnce({ comment: { commentId: "r" } });
    await postCommentReply({
      inReplyTo: "c1",
      content: "x",
      clientRequestToken: "tok-2",
    });
    expect(mockSend.mock.calls[0]![0].input.clientRequestToken).toBe("tok-2");
  });

  it("propagates API errors", async () => {
    const error = new Error("comment not found");
    error.name = "CommentDoesNotExistException";
    mockSend.mockRejectedValueOnce(error);

    await expect(
      postCommentReply({
        inReplyTo: "nonexistent",
        content: "reply",
      }),
    ).rejects.toThrow("comment not found");
  });

  it("throws when API returns empty comment", async () => {
    mockSend.mockResolvedValueOnce({ comment: undefined });

    await expect(
      postCommentReply({
        inReplyTo: "comment-1",
        content: "reply",
      }),
    ).rejects.toThrow("Empty reply response from CodeCommit API.");
  });
});

describe("overrideApprovalRules", () => {
  it("sends the override status on the revision given", async () => {
    mockSend.mockResolvedValueOnce({});
    await overrideApprovalRules({
      pullRequestId: "42",
      revisionId: "rev-1",
      overrideStatus: "OVERRIDE",
    });
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: { pullRequestId: "42", revisionId: "rev-1", overrideStatus: "OVERRIDE" },
      }),
    );
  });
});

describe("getOverrideState", () => {
  it("answers who overrode, or not overridden", async () => {
    mockSend.mockResolvedValueOnce({ overridden: true, overrider: "arn:aws:iam::1:user/carol" });
    expect(await getOverrideState({ pullRequestId: "42", revisionId: "rev-1" })).toEqual({
      overridden: true,
      overrider: "arn:aws:iam::1:user/carol",
    });
    mockSend.mockResolvedValueOnce({});
    expect(await getOverrideState({ pullRequestId: "42", revisionId: "rev-1" })).toEqual({
      overridden: false,
    });
  });
});

describe("updateApprovalState", () => {
  it("sends Approve command with correct parameters", async () => {
    mockSend.mockResolvedValueOnce({});
    await updateApprovalState({
      pullRequestId: "42",
      revisionId: "rev-1",
      approvalState: "APPROVE",
    });
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          pullRequestId: "42",
          revisionId: "rev-1",
          approvalState: "APPROVE",
        },
      }),
    );
  });

  it("sends Revoke command with correct parameters", async () => {
    mockSend.mockResolvedValueOnce({});
    await updateApprovalState({
      pullRequestId: "42",
      revisionId: "rev-1",
      approvalState: "REVOKE",
    });
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          pullRequestId: "42",
          revisionId: "rev-1",
          approvalState: "REVOKE",
        },
      }),
    );
  });

  it("propagates API errors", async () => {
    const error = new Error("Access denied");
    error.name = "AccessDeniedException";
    mockSend.mockRejectedValueOnce(error);
    await expect(
      updateApprovalState({
        pullRequestId: "42",
        revisionId: "rev-1",
        approvalState: "APPROVE",
      }),
    ).rejects.toThrow("Access denied");
  });
});

describe("getApprovalStates", () => {
  it("returns approval list when approvals exist", async () => {
    mockSend.mockResolvedValueOnce({
      approvals: [{ userArn: "arn:aws:iam::123456789012:user/taro", approvalState: "APPROVE" }],
    });
    const result = await getApprovalStates({
      pullRequestId: "42",
      revisionId: "rev-1",
    });
    expect(result).toHaveLength(1);
    expect(result[0]!.approvalState).toBe("APPROVE");
  });

  it("returns empty array when no approvals", async () => {
    mockSend.mockResolvedValueOnce({ approvals: undefined });
    const result = await getApprovalStates({
      pullRequestId: "42",
      revisionId: "rev-1",
    });
    expect(result).toHaveLength(0);
  });

  it("propagates API errors", async () => {
    const error = new Error("not found");
    error.name = "PullRequestDoesNotExistException";
    mockSend.mockRejectedValueOnce(error);
    await expect(
      getApprovalStates({
        pullRequestId: "42",
        revisionId: "rev-1",
      }),
    ).rejects.toThrow("not found");
  });
});

describe("evaluateApprovalRules", () => {
  it("returns evaluation when rules are satisfied", async () => {
    mockSend.mockResolvedValueOnce({
      evaluation: {
        approved: true,
        overridden: false,
        approvalRulesSatisfied: ["RequireOneApproval"],
        approvalRulesNotSatisfied: [],
      },
    });
    const result = await evaluateApprovalRules({
      pullRequestId: "42",
      revisionId: "rev-1",
    });
    expect(result).not.toBeNull();
    expect(result!.approved).toBe(true);
    expect(result!.approvalRulesSatisfied).toHaveLength(1);
  });

  it("returns evaluation when rules are not satisfied", async () => {
    mockSend.mockResolvedValueOnce({
      evaluation: {
        approved: false,
        overridden: false,
        approvalRulesSatisfied: [],
        approvalRulesNotSatisfied: ["RequireOneApproval"],
      },
    });
    const result = await evaluateApprovalRules({
      pullRequestId: "42",
      revisionId: "rev-1",
    });
    expect(result).not.toBeNull();
    expect(result!.approved).toBe(false);
  });

  it("returns null when evaluation is undefined", async () => {
    mockSend.mockResolvedValueOnce({ evaluation: undefined });
    const result = await evaluateApprovalRules({
      pullRequestId: "42",
      revisionId: "rev-1",
    });
    expect(result).toBeNull();
  });

  it("propagates API errors", async () => {
    const error = new Error("no rules");
    mockSend.mockRejectedValueOnce(error);
    await expect(
      evaluateApprovalRules({
        pullRequestId: "42",
        revisionId: "rev-1",
      }),
    ).rejects.toThrow("no rules");
  });
});

describe("getBlobContent", () => {
  it("returns the blob's bytes", async () => {
    const bytes = new TextEncoder().encode("const x = 1;");
    mockSend.mockResolvedValueOnce({ content: bytes });
    expect(await getBlobContent("my-service", "blob1")).toBe(bytes);
  });

  it("returns no bytes when there is no content", async () => {
    mockSend.mockResolvedValueOnce({ content: undefined });
    expect(await getBlobContent("my-service", "blob1")).toEqual(new Uint8Array());
  });
});

describe("mergePullRequest", () => {
  it("uses MergePullRequestByFastForwardCommand for fast-forward strategy", async () => {
    const mockPR = { pullRequestId: "42", pullRequestStatus: "CLOSED" };
    mockSend.mockResolvedValueOnce({ pullRequest: mockPR });

    const result = await mergePullRequest({
      pullRequestId: "42",
      repositoryName: "my-service",
      strategy: "fast-forward",
    });

    expect(result).toEqual(mockPR);
    const sentCommand = mockSend.mock.calls[0]![0];
    expect(sentCommand.constructor.name).toBe("MergePullRequestByFastForwardCommand");
    expect(sentCommand.input).toEqual({
      pullRequestId: "42",
      repositoryName: "my-service",
      sourceCommitId: undefined,
    });
  });

  it("uses MergePullRequestBySquashCommand for squash strategy", async () => {
    const mockPR = { pullRequestId: "42", pullRequestStatus: "CLOSED" };
    mockSend.mockResolvedValueOnce({ pullRequest: mockPR });

    const result = await mergePullRequest({
      pullRequestId: "42",
      repositoryName: "my-service",
      strategy: "squash",
    });

    expect(result).toEqual(mockPR);
    const sentCommand = mockSend.mock.calls[0]![0];
    expect(sentCommand.constructor.name).toBe("MergePullRequestBySquashCommand");
  });

  it("uses MergePullRequestByThreeWayCommand for three-way strategy", async () => {
    const mockPR = { pullRequestId: "42", pullRequestStatus: "CLOSED" };
    mockSend.mockResolvedValueOnce({ pullRequest: mockPR });

    const result = await mergePullRequest({
      pullRequestId: "42",
      repositoryName: "my-service",
      strategy: "three-way",
    });

    expect(result).toEqual(mockPR);
    const sentCommand = mockSend.mock.calls[0]![0];
    expect(sentCommand.constructor.name).toBe("MergePullRequestByThreeWayCommand");
  });

  it("passes sourceCommitId when provided", async () => {
    mockSend.mockResolvedValueOnce({ pullRequest: { pullRequestId: "42" } });

    await mergePullRequest({
      pullRequestId: "42",
      repositoryName: "my-service",
      sourceCommitId: "abc123",
      strategy: "fast-forward",
    });

    const sentCommand = mockSend.mock.calls[0]![0];
    expect(sentCommand.input.sourceCommitId).toBe("abc123");
  });

  it("propagates API errors", async () => {
    const error = new Error("merge failed");
    error.name = "ManualMergeRequiredException";
    mockSend.mockRejectedValueOnce(error);

    await expect(
      mergePullRequest({
        pullRequestId: "42",
        repositoryName: "my-service",
        strategy: "fast-forward",
      }),
    ).rejects.toThrow("merge failed");
  });

  it("throws when API returns empty pullRequest", async () => {
    mockSend.mockResolvedValueOnce({ pullRequest: undefined });

    await expect(
      mergePullRequest({
        pullRequestId: "42",
        repositoryName: "my-service",
        strategy: "fast-forward",
      }),
    ).rejects.toThrow("Empty merge response from CodeCommit API.");
  });
});

describe("getMergeConflicts", () => {
  it("returns mergeable summary when no conflicts", async () => {
    mockSend.mockResolvedValueOnce({
      mergeable: true,
      conflictMetadataList: [],
    });

    const result = await getMergeConflicts({
      repositoryName: "my-service",
      sourceCommitId: "abc123",
      destinationCommitId: "def456",
      strategy: "fast-forward",
    });

    expect(result).toEqual({
      mergeable: true,
      conflictCount: 0,
      conflictFiles: [],
    });
    expect(mockSend.mock.calls[0]![0].input).not.toHaveProperty("nextToken");
  });

  it("returns conflict details when conflicts exist", async () => {
    mockSend.mockResolvedValueOnce({
      mergeable: false,
      conflictMetadataList: [
        { filePath: "src/auth.ts", numberOfConflicts: 2 },
        { filePath: "src/config.ts", numberOfConflicts: 1 },
      ],
    });

    const result = await getMergeConflicts({
      repositoryName: "my-service",
      sourceCommitId: "abc123",
      destinationCommitId: "def456",
      strategy: "squash",
    });

    expect(result).toEqual({
      mergeable: false,
      conflictCount: 2,
      conflictFiles: ["src/auth.ts", "src/config.ts"],
    });
  });

  it("counts the conflicting files on every page", async () => {
    mockSend
      .mockResolvedValueOnce({
        mergeable: false,
        conflictMetadataList: [{ filePath: "a.ts" }, { filePath: "b.ts" }],
        nextToken: "t1",
      })
      .mockResolvedValueOnce({ mergeable: false, conflictMetadataList: [{ filePath: "c.ts" }] });

    const result = await getMergeConflicts({
      repositoryName: "my-service",
      sourceCommitId: "abc123",
      destinationCommitId: "def456",
      strategy: "three-way",
    });

    expect(result).toEqual({
      mergeable: false,
      conflictCount: 3,
      conflictFiles: ["a.ts", "b.ts", "c.ts"],
    });
    expect(mockSend.mock.calls[1]![0]!.input.nextToken).toBe("t1");
  });

  it("uses (unknown) for conflict files with missing filePath", async () => {
    mockSend.mockResolvedValueOnce({
      mergeable: false,
      conflictMetadataList: [{ filePath: undefined, numberOfConflicts: 1 }],
    });

    const result = await getMergeConflicts({
      repositoryName: "my-service",
      sourceCommitId: "abc123",
      destinationCommitId: "def456",
      strategy: "squash",
    });

    expect(result.conflictFiles).toEqual(["(unknown)"]);
  });

  it("maps merge strategy to correct mergeOption", async () => {
    mockSend.mockResolvedValueOnce({ mergeable: true, conflictMetadataList: [] });
    await getMergeConflicts({
      repositoryName: "my-service",
      sourceCommitId: "abc",
      destinationCommitId: "def",
      strategy: "fast-forward",
    });
    expect(mockSend.mock.calls[0]![0]!.input.mergeOption).toBe("FAST_FORWARD_MERGE");

    mockSend.mockResolvedValueOnce({ mergeable: true, conflictMetadataList: [] });
    await getMergeConflicts({
      repositoryName: "my-service",
      sourceCommitId: "abc",
      destinationCommitId: "def",
      strategy: "squash",
    });
    expect(mockSend.mock.calls[1]![0]!.input.mergeOption).toBe("SQUASH_MERGE");

    mockSend.mockResolvedValueOnce({ mergeable: true, conflictMetadataList: [] });
    await getMergeConflicts({
      repositoryName: "my-service",
      sourceCommitId: "abc",
      destinationCommitId: "def",
      strategy: "three-way",
    });
    expect(mockSend.mock.calls[2]![0]!.input.mergeOption).toBe("THREE_WAY_MERGE");
  });

  it("handles undefined mergeable and conflictMetadataList", async () => {
    mockSend.mockResolvedValueOnce({
      mergeable: undefined,
      conflictMetadataList: undefined,
    });

    const result = await getMergeConflicts({
      repositoryName: "my-service",
      sourceCommitId: "abc",
      destinationCommitId: "def",
      strategy: "three-way",
    });

    expect(result).toEqual({
      mergeable: false,
      conflictCount: 0,
      conflictFiles: [],
    });
  });

  it("propagates API errors", async () => {
    const error = new Error("access denied");
    error.name = "AccessDeniedException";
    mockSend.mockRejectedValueOnce(error);

    await expect(
      getMergeConflicts({
        repositoryName: "my-service",
        sourceCommitId: "abc",
        destinationCommitId: "def",
        strategy: "fast-forward",
      }),
    ).rejects.toThrow("access denied");
  });
});

describe("closePullRequest", () => {
  it("sends UpdatePullRequestStatusCommand with CLOSED status", async () => {
    const mockPR = { pullRequestId: "42", pullRequestStatus: "CLOSED" };
    mockSend.mockResolvedValueOnce({ pullRequest: mockPR });

    const result = await closePullRequest({
      pullRequestId: "42",
    });

    expect(result).toEqual(mockPR);
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          pullRequestId: "42",
          pullRequestStatus: "CLOSED",
        },
      }),
    );
  });

  it("propagates API errors", async () => {
    const error = new Error("already closed");
    error.name = "PullRequestAlreadyClosedException";
    mockSend.mockRejectedValueOnce(error);

    await expect(
      closePullRequest({
        pullRequestId: "42",
      }),
    ).rejects.toThrow("already closed");
  });

  it("throws when API returns empty pullRequest", async () => {
    mockSend.mockResolvedValueOnce({ pullRequest: undefined });

    await expect(
      closePullRequest({
        pullRequestId: "42",
      }),
    ).rejects.toThrow("Empty close response from CodeCommit API.");
  });
});

// The walk stops at parent123 (the merge base) or at a root commit.
const getCommit = async (repo: string, id: string) =>
  (await getCommitsForPR(repo, id, "parent123"))[0]!;

describe("getCommitsForPR reading one commit", () => {
  it("returns CommitInfo with correct fields", async () => {
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "abc1234567890",
        parents: ["parent123"],
        message: "Fix login timeout\n\nDetailed description",
        author: {
          name: "watany",
          email: "watany@example.com",
          date: "1707868800",
        },
      },
    });

    const result = await getCommit("my-service", "abc1234567890");
    expect(result.commitId).toBe("abc1234567890");
    expect(result.shortId).toBe("abc1234");
    expect(result.message).toBe("Fix login timeout");
    expect(result.authorName).toBe("watany");
    expect(result.authorDate).toBeInstanceOf(Date);
    expect(result.parentIds).toEqual(["parent123"]);
  });

  it("reads CodeCommit's date: epoch seconds and a GMT offset", async () => {
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "abc1234",
        parents: [],
        message: "test",
        author: { name: "watany", date: "1707868800 +0900" },
      },
    });
    const result = await getCommit("my-service", "abc1234");
    expect(result.authorDate.toISOString()).toBe("2024-02-14T00:00:00.000Z");
  });

  it("throws when commit is undefined", async () => {
    mockSend.mockResolvedValueOnce({ commit: undefined });
    await expect(getCommit("my-service", "nonexistent")).rejects.toThrow(
      "Commit nonexistent not found.",
    );
  });

  it("extracts first line of multiline message", async () => {
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "abc1234",
        parents: [],
        message: "First line\nSecond line\nThird line",
        author: { name: "watany", date: "1707868800" },
      },
    });

    const result = await getCommit("my-service", "abc1234");
    expect(result.message).toBe("First line");
  });

  it("defaults authorName to unknown when not set", async () => {
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "abc1234",
        parents: [],
        message: "test",
        author: { date: "1707868800" },
      },
    });

    const result = await getCommit("my-service", "abc1234");
    expect(result.authorName).toBe("unknown");
  });

  it("reads epoch seconds without an offset", async () => {
    mockSend.mockResolvedValueOnce({
      commit: { commitId: "abc1234", parents: [], message: "t", author: { date: "1707868800" } },
    });
    expect((await getCommit("my-service", "abc1234")).authorDate.toISOString()).toBe(
      "2024-02-14T00:00:00.000Z",
    );
  });

  it.each(["x1707868800", "1707868800 +09", "1707868800 +0900 x"])(
    "takes a date it cannot read (%s) as now",
    async (date) => {
      const before = Date.now();
      mockSend.mockResolvedValueOnce({
        commit: { commitId: "abc1234", parents: [], message: "t", author: { date } },
      });
      expect(
        (await getCommit("my-service", "abc1234")).authorDate.getTime(),
      ).toBeGreaterThanOrEqual(before);
    },
  );

  it("defaults authorDate to now when not set", async () => {
    const before = Date.now();
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "abc1234",
        parents: [],
        message: "test",
        author: { name: "watany" },
      },
    });

    const result = await getCommit("my-service", "abc1234");
    expect(result.authorDate.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("handles empty message", async () => {
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "abc1234",
        parents: [],
        message: undefined,
        author: { name: "watany", date: "1707868800" },
      },
    });

    const result = await getCommit("my-service", "abc1234");
    expect(result.message).toBe("");
  });

  it("handles undefined parents", async () => {
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "abc1234",
        parents: undefined,
        message: "test",
        author: { name: "watany", date: "1707868800" },
      },
    });

    const result = await getCommit("my-service", "abc1234");
    expect(result.parentIds).toEqual([]);
  });

  it("falls back to input commitId when commit.commitId is undefined", async () => {
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: undefined,
        parents: [],
        message: "test",
        author: { name: "watany", date: "1707868800" },
      },
    });

    const result = await getCommit("my-service", "fallback123");
    expect(result.commitId).toBe("fallback123");
    expect(result.shortId).toBe("fallbac");
  });
});

const answerGraph = (graph: Record<string, string[]>) =>
  mockSend.mockImplementation(async (cmd: { input: { commitId: string } }) => ({
    commit: {
      commitId: cmd.input.commitId,
      parents: graph[cmd.input.commitId] ?? [],
      message: cmd.input.commitId,
      author: { name: "a", date: "1707868800" },
    },
  }));

describe("getCommitsForPR", () => {
  it("returns commits in chronological order (oldest first)", async () => {
    // sourceCommit = commit3, mergeBase = base
    // commit3 -> commit2 -> commit1 -> base
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "commit3",
        parents: ["commit2"],
        message: "Third commit",
        author: { name: "watany", date: "1707868803" },
      },
    });
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "commit2",
        parents: ["commit1"],
        message: "Second commit",
        author: { name: "watany", date: "1707868802" },
      },
    });
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "commit1",
        parents: ["base"],
        message: "First commit",
        author: { name: "watany", date: "1707868801" },
      },
    });

    const result = await getCommitsForPR("my-service", "commit3", "base");
    expect(result).toHaveLength(3);
    expect(result[0]!.commitId).toBe("commit1");
    expect(result[1]!.commitId).toBe("commit2");
    expect(result[2]!.commitId).toBe("commit3");
  });

  it("returns single commit when parent is mergeBase", async () => {
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "commit1",
        parents: ["base"],
        message: "Only commit",
        author: { name: "watany", date: "1707868801" },
      },
    });

    const result = await getCommitsForPR("my-service", "commit1", "base");
    expect(result).toHaveLength(1);
    expect(result[0]!.commitId).toBe("commit1");
  });

  it("returns empty array when sourceCommit equals mergeBase", async () => {
    const result = await getCommitsForPR("my-service", "base", "base");
    expect(result).toHaveLength(0);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("stops when commit has no parents", async () => {
    mockSend.mockResolvedValueOnce({
      commit: {
        commitId: "orphan",
        parents: [],
        message: "Orphan commit",
        author: { name: "watany", date: "1707868801" },
      },
    });

    const result = await getCommitsForPR("my-service", "orphan", "base");
    expect(result).toHaveLength(1);
    expect(result[0]!.commitId).toBe("orphan");
  });

  describe("past a merge", () => {
    it("stops where the first-parent chain enters the merge base's history", async () => {
      // m merged f1 into an older commit of the destination: a is behind the merge base b0.
      answerGraph({ m: ["a", "f1"], b0: ["a"], f1: ["b0"] });
      const result = await getCommitsForPR("my-service", "m", "b0");
      expect(result.map((c) => c.commitId)).toEqual(["m"]);
    });

    it("reads at most MAX_COMMITS of the merge base's ancestors", async () => {
      const graph: Record<string, string[]> = { m: ["f1", "d"], f1: ["b0"] };
      for (let i = 0; i < 200; i++) graph[`b${i}`] = [`b${i + 1}`];
      answerGraph(graph);
      const result = await getCommitsForPR("my-service", "m", "b0");
      expect(result.map((c) => c.commitId)).toEqual(["f1", "m"]);
      // m and f1, then b0 to b99 while looking for f1 in the merge base's history.
      expect(mockSend).toHaveBeenCalledTimes(102);
    });
  });

  it("limits to MAX_COMMITS (100)", async () => {
    // Create a chain of 101 commits that never reaches mergeBase
    for (let i = 0; i < 100; i++) {
      mockSend.mockResolvedValueOnce({
        commit: {
          commitId: `commit-${i}`,
          parents: [`commit-${i + 1}`],
          message: `Commit ${i}`,
          author: { name: "watany", date: "1707868800" },
        },
      });
    }

    const result = await getCommitsForPR("my-service", "commit-0", "unreachable");
    expect(result).toHaveLength(100);
  });
});

describe("getAllDifferences", () => {
  it("returns differences between two commits", async () => {
    mockSend.mockResolvedValueOnce({
      differences: [
        {
          beforeBlob: { blobId: "b1", path: "src/auth.ts" },
          afterBlob: { blobId: "b2", path: "src/auth.ts" },
        },
      ],
    });

    const result = await getAllDifferences("my-service", "parent1", "commit1");
    expect(result).toHaveLength(1);
    expect(result[0]!.afterBlob?.path).toBe("src/auth.ts");
  });

  it("returns empty array when no differences", async () => {
    mockSend.mockResolvedValueOnce({ differences: undefined });

    const result = await getAllDifferences("my-service", "parent1", "commit1");
    expect(result).toHaveLength(0);
  });

  it("passes correct commit specifiers", async () => {
    mockSend.mockResolvedValueOnce({ differences: [] });

    await getAllDifferences("my-service", "parentABC", "commitDEF");

    const sentCommand = mockSend.mock.calls[0]![0];
    expect(sentCommand.input).toEqual(
      expect.objectContaining({
        repositoryName: "my-service",
        beforeCommitSpecifier: "parentABC",
        afterCommitSpecifier: "commitDEF",
      }),
    );
  });

  it("paginates when NextToken is present", async () => {
    mockSend.mockResolvedValueOnce({
      differences: [{ beforeBlob: { blobId: "b1" }, afterBlob: { blobId: "b2" } }],
      NextToken: "page2",
    });
    mockSend.mockResolvedValueOnce({
      differences: [{ beforeBlob: { blobId: "b3" }, afterBlob: { blobId: "b4" } }],
      NextToken: undefined,
    });

    const result = await getAllDifferences("my-service", "parent1", "commit1");
    expect(result).toHaveLength(2);
    expect(mockSend).toHaveBeenCalledTimes(2);
  });
});

describe("updateComment", () => {
  it("sends UpdateCommentCommand with correct parameters and returns updated comment", async () => {
    const mockComment = {
      commentId: "comment-1",
      content: "Updated content",
      authorArn: "arn:aws:iam::123456789012:user/watany",
    };
    mockSend.mockResolvedValueOnce({ comment: mockComment });

    const result = await updateComment({
      commentId: "comment-1",
      content: "Updated content",
    });

    expect(result).toEqual(mockComment);
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          commentId: "comment-1",
          content: "Updated content",
        },
      }),
    );
  });

  it("propagates API errors", async () => {
    const error = new Error("not your comment");
    error.name = "CommentNotCreatedByCallerException";
    mockSend.mockRejectedValueOnce(error);

    await expect(
      updateComment({
        commentId: "comment-1",
        content: "New content",
      }),
    ).rejects.toThrow("not your comment");
  });

  it("throws when API returns empty comment", async () => {
    mockSend.mockResolvedValueOnce({ comment: undefined });

    await expect(
      updateComment({
        commentId: "comment-1",
        content: "Updated",
      }),
    ).rejects.toThrow("Empty update response from CodeCommit API.");
  });
});

describe("deleteComment", () => {
  it("sends DeleteCommentContentCommand with correct parameters and returns deleted comment", async () => {
    const mockComment = {
      commentId: "comment-1",
      content: "",
      deleted: true,
      authorArn: "arn:aws:iam::123456789012:user/watany",
    };
    mockSend.mockResolvedValueOnce({ comment: mockComment });

    const result = await deleteComment({
      commentId: "comment-1",
    });

    expect(result).toEqual(mockComment);
    expect(result.deleted).toBe(true);
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          commentId: "comment-1",
        },
      }),
    );
  });

  it("propagates API errors", async () => {
    const error = new Error("already deleted");
    error.name = "CommentDeletedException";
    mockSend.mockRejectedValueOnce(error);

    await expect(
      deleteComment({
        commentId: "comment-1",
      }),
    ).rejects.toThrow("already deleted");
  });

  it("throws when API returns empty comment", async () => {
    mockSend.mockResolvedValueOnce({ comment: undefined });

    await expect(
      deleteComment({
        commentId: "comment-1",
      }),
    ).rejects.toThrow("Empty delete response from CodeCommit API.");
  });
});

describe("putReaction", () => {
  it("sends PutCommentReactionCommand with correct parameters", async () => {
    mockSend.mockResolvedValueOnce({});

    await putReaction({
      commentId: "comment-1",
      reactionValue: ":thumbsup:",
    });

    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          commentId: "comment-1",
          reactionValue: ":thumbsup:",
        },
      }),
    );
  });

  it("propagates API errors", async () => {
    const error = new Error("comment deleted");
    error.name = "CommentDeletedException";
    mockSend.mockRejectedValueOnce(error);

    await expect(
      putReaction({
        commentId: "comment-1",
        reactionValue: ":thumbsup:",
      }),
    ).rejects.toThrow("comment deleted");
  });
});

describe("getReactionsForComments", () => {
  it("aggregates reaction users and deleted-user counts per comment", async () => {
    mockSend.mockResolvedValueOnce({
      reactionsForComment: [
        {
          reaction: { emoji: "👍", shortCode: ":thumbsup:", unicode: "U+1F44D" },
          reactionUsers: [
            "arn:aws:iam::123456789012:user/alice",
            "arn:aws:iam::123456789012:user/bob",
          ],
          reactionsFromDeletedUsersCount: 0,
        },
        {
          reaction: { emoji: "🎉", shortCode: ":hooray:", unicode: "U+1F389" },
          reactionUsers: ["arn:aws:iam::123456789012:user/alice"],
          reactionsFromDeletedUsersCount: 1,
        },
      ],
    });

    const result = await getReactionsForComments(["comment-1"]);
    expect(result.get("comment-1")).toEqual([
      {
        emoji: "👍",
        shortCode: ":thumbsup:",
        count: 2,
        userArns: ["arn:aws:iam::123456789012:user/alice", "arn:aws:iam::123456789012:user/bob"],
      },
      {
        emoji: "🎉",
        shortCode: ":hooray:",
        count: 2,
        userArns: ["arn:aws:iam::123456789012:user/alice"],
      },
    ]);
  });

  it("omits comments that have no reactions", async () => {
    mockSend.mockResolvedValueOnce({
      reactionsForComment: undefined,
    });

    const result = await getReactionsForComments(["comment-1"]);
    expect(result.size).toBe(0);
  });

  it("includes deleted users in count", async () => {
    mockSend.mockResolvedValueOnce({
      reactionsForComment: [
        {
          reaction: { emoji: "👍", shortCode: ":thumbsup:" },
          reactionUsers: ["arn:aws:iam::123456789012:user/alice"],
          reactionsFromDeletedUsersCount: 3,
        },
      ],
    });

    const result = await getReactionsForComments(["comment-1"]);
    expect(result.get("comment-1")?.[0]!.count).toBe(4);
  });

  it("handles missing reaction fields gracefully", async () => {
    mockSend.mockResolvedValueOnce({
      reactionsForComment: [
        {
          reaction: {},
          reactionUsers: undefined,
          reactionsFromDeletedUsersCount: undefined,
        },
      ],
    });

    const result = await getReactionsForComments(["comment-1"]);
    expect(result.get("comment-1")).toEqual([
      {
        emoji: "",
        shortCode: "",
        count: 0,
        userArns: [],
      },
    ]);
  });

  it("returns Map of commentId to ReactionSummary arrays", async () => {
    mockSend.mockResolvedValueOnce({
      reactionsForComment: [
        {
          reaction: { emoji: "👍", shortCode: ":thumbsup:" },
          reactionUsers: ["arn:aws:iam::123456789012:user/alice"],
          reactionsFromDeletedUsersCount: 0,
        },
      ],
    });
    mockSend.mockResolvedValueOnce({
      reactionsForComment: [
        {
          reaction: { emoji: "🎉", shortCode: ":hooray:" },
          reactionUsers: ["arn:aws:iam::123456789012:user/bob"],
          reactionsFromDeletedUsersCount: 0,
        },
      ],
    });

    const result = await getReactionsForComments(["c1", "c2"]);
    expect(result.size).toBe(2);
    expect(result.get("c1")?.[0]!.emoji).toBe("👍");
    expect(result.get("c2")?.[0]!.emoji).toBe("🎉");
  });

  it("continues when individual comment errors occur", async () => {
    mockSend.mockRejectedValueOnce(new Error("deleted"));
    mockSend.mockResolvedValueOnce({
      reactionsForComment: [
        {
          reaction: { emoji: "👍", shortCode: ":thumbsup:" },
          reactionUsers: ["arn:aws:iam::123456789012:user/alice"],
          reactionsFromDeletedUsersCount: 0,
        },
      ],
    });

    const result = await getReactionsForComments(["c1", "c2"]);
    expect(result.size).toBe(1);
    expect(result.has("c1")).toBe(false);
    expect(result.get("c2")?.[0]!.emoji).toBe("👍");
  });

  it("returns empty Map for empty commentIds list", async () => {
    const result = await getReactionsForComments([]);
    expect(result.size).toBe(0);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("limits concurrency to 15 workers", async () => {
    let activeCalls = 0;
    let maxConcurrent = 0;
    const ids = Array.from({ length: 30 }, (_, i) => `c${i}`);

    mockSend.mockImplementation(
      () =>
        new Promise((resolve) => {
          activeCalls++;
          maxConcurrent = Math.max(maxConcurrent, activeCalls);
          setTimeout(() => {
            activeCalls--;
            resolve({ reactionsForComment: [] });
          }, 10);
        }),
    );

    await getReactionsForComments(ids);
    expect(maxConcurrent).toBe(15);
    expect(mockSend).toHaveBeenCalledTimes(30);
  });
});

describe("getPullRequestActivity", () => {
  it("returns events and nextToken from API response", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          pullRequestId: "42",
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_CREATED",
          actorArn: "arn:aws:iam::123456789012:user/watany",
        },
      ],
      nextToken: "token123",
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events).toHaveLength(1);
    expect(result.events[0]!.eventType).toBe("PULL_REQUEST_CREATED");
    expect(result.events[0]!.description).toBe("created this PR");
    expect(result.events[0]!.actorArn).toBe("arn:aws:iam::123456789012:user/watany");
    expect(result.nextToken).toBe("token123");
  });

  it("returns empty events and undefined nextToken when no events", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [],
      nextToken: undefined,
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events).toHaveLength(0);
    expect(result.nextToken).toBeUndefined();
  });

  it("returns empty events when pullRequestEvents is undefined in response", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: undefined,
      nextToken: undefined,
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events).toHaveLength(0);
  });

  it("uses UNKNOWN as eventType when pullRequestEventType is undefined", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: undefined,
          actorArn: "arn:aws:iam::123456789012:user/watany",
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.eventType).toBe("UNKNOWN");
  });

  it("passes nextToken for pagination", async () => {
    mockSend.mockResolvedValueOnce({ pullRequestEvents: [], nextToken: undefined });

    await getPullRequestActivity({ pullRequestId: "42", nextToken: "prevToken" });
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ nextToken: "prevToken" }),
      }),
    );
  });

  it("propagates API errors", async () => {
    mockSend.mockRejectedValueOnce(new Error("PullRequestDoesNotExistException"));
    await expect(getPullRequestActivity({ pullRequestId: "999" })).rejects.toThrow(
      "PullRequestDoesNotExistException",
    );
  });

  it("maps PULL_REQUEST_STATUS_CHANGED CLOSED to 'closed this PR'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_STATUS_CHANGED",
          actorArn: "arn:aws:iam::123456789012:user/watany",
          pullRequestStatusChangedEventMetadata: { pullRequestStatus: "CLOSED" },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("closed this PR");
  });

  it("maps PULL_REQUEST_STATUS_CHANGED OPEN to 'reopened this PR'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_STATUS_CHANGED",
          actorArn: "arn:aws:iam::123456789012:user/watany",
          pullRequestStatusChangedEventMetadata: { pullRequestStatus: "OPEN" },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("reopened this PR");
  });

  it("maps PULL_REQUEST_APPROVAL_STATE_CHANGED APPROVE to 'approved this PR'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_STATE_CHANGED",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalStateChangedEventMetadata: { approvalStatus: "APPROVE" },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("approved this PR");
  });

  it("maps PULL_REQUEST_APPROVAL_STATE_CHANGED REVOKE to 'revoked approval'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_STATE_CHANGED",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalStateChangedEventMetadata: { approvalStatus: "REVOKE" },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("revoked approval");
  });

  it("maps PULL_REQUEST_MERGE_STATE_CHANGED merged to 'merged this PR'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_MERGE_STATE_CHANGED",
          actorArn: "arn:aws:iam::123456789012:user/watany",
          pullRequestMergedStateChangedEventMetadata: {
            mergeMetadata: { isMerged: true },
          },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("merged this PR");
  });

  it("maps unknown event type to the event type string", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_UNKNOWN_FUTURE_TYPE",
          actorArn: "arn:aws:iam::123456789012:user/watany",
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("PULL_REQUEST_UNKNOWN_FUTURE_TYPE");
  });

  it("uses empty string for actorArn when missing", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_CREATED",
          actorArn: undefined,
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.actorArn).toBe("");
  });

  it("maps PULL_REQUEST_SOURCE_REFERENCE_UPDATED to 'updated the source branch'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_SOURCE_REFERENCE_UPDATED",
          actorArn: "arn:aws:iam::123456789012:user/watany",
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("updated the source branch");
  });

  it("maps PULL_REQUEST_APPROVAL_RULE_CREATED with rule name", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_RULE_CREATED",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalRuleEventMetadata: { approvalRuleName: "2 approvers" },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe('created approval rule "2 approvers"');
  });

  it("maps PULL_REQUEST_APPROVAL_RULE_DELETED with rule name", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_RULE_DELETED",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalRuleEventMetadata: { approvalRuleName: "old-rule" },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe('deleted approval rule "old-rule"');
  });

  it("maps PULL_REQUEST_APPROVAL_RULE_UPDATED with rule name", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_RULE_UPDATED",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalRuleEventMetadata: { approvalRuleName: "my-rule" },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe('updated approval rule "my-rule"');
  });

  it("maps PULL_REQUEST_APPROVAL_RULE_OVERRIDDEN OVERRIDE to 'overrode approval rules'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_RULE_OVERRIDDEN",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalRuleOverriddenEventMetadata: { overrideStatus: "OVERRIDE" },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("overrode approval rules");
  });

  it("maps PULL_REQUEST_APPROVAL_RULE_OVERRIDDEN REVOKE to 'revoked approval rule override'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_RULE_OVERRIDDEN",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalRuleOverriddenEventMetadata: { overrideStatus: "REVOKE" },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("revoked approval rule override");
  });

  it("maps PULL_REQUEST_APPROVALS_RESET to 'approvals reset (source branch updated)'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVALS_RESET",
          actorArn: "arn:aws:iam::123456789012:user/watany",
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("approvals reset (source branch updated)");
  });

  it("maps PULL_REQUEST_STATUS_CHANGED unknown status to 'changed PR status'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_STATUS_CHANGED",
          actorArn: "arn:aws:iam::123456789012:user/watany",
          pullRequestStatusChangedEventMetadata: { pullRequestStatus: "UNKNOWN_STATUS" },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("changed PR status");
  });

  it("maps PULL_REQUEST_MERGE_STATE_CHANGED not merged to 'merge state changed'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_MERGE_STATE_CHANGED",
          actorArn: "arn:aws:iam::123456789012:user/watany",
          pullRequestMergedStateChangedEventMetadata: {
            mergeMetadata: { isMerged: false },
          },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("merge state changed");
  });

  it("maps PULL_REQUEST_APPROVAL_RULE_OVERRIDDEN unknown status to 'changed approval rule override'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_RULE_OVERRIDDEN",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalRuleOverriddenEventMetadata: { overrideStatus: "UNKNOWN" as any },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("changed approval rule override");
  });

  it("maps PULL_REQUEST_APPROVAL_STATE_CHANGED unknown status to 'changed approval state'", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_STATE_CHANGED",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalStateChangedEventMetadata: { approvalStatus: "UNKNOWN" as any },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe("changed approval state");
  });

  it("uses epoch Date when eventDate is missing", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: undefined,
          pullRequestEventType: "PULL_REQUEST_CREATED",
          actorArn: "arn:aws:iam::123456789012:user/watany",
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.eventDate).toEqual(new Date(0));
  });

  it("approval rule created with no rule name defaults to empty string", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_RULE_CREATED",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalRuleEventMetadata: { approvalRuleName: undefined },
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe('created approval rule ""');
  });

  it("approval rule deleted with no rule name defaults to empty string", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_RULE_DELETED",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalRuleEventMetadata: undefined,
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe('deleted approval rule ""');
  });

  it("approval rule updated with no rule name defaults to empty string", async () => {
    mockSend.mockResolvedValueOnce({
      pullRequestEvents: [
        {
          eventDate: new Date("2026-02-18T10:00:00Z"),
          pullRequestEventType: "PULL_REQUEST_APPROVAL_RULE_UPDATED",
          actorArn: "arn:aws:iam::123456789012:user/taro",
          approvalRuleEventMetadata: undefined,
        },
      ],
    });

    const result = await getPullRequestActivity({ pullRequestId: "42" });
    expect(result.events[0]!.description).toBe('updated approval rule ""');
  });
});
