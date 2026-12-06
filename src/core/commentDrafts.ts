import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PullRequest } from "@aws-sdk/client-codecommit";
import { explainAwsError, isCredentialError, wasNotSent } from "../aws/errors.js";
import { accountOf, type DraftsRead, type LocalState } from "../state/local.js";
import type { ReviewService } from "./review.js";

/** The commits a comment is posted against: the PR's destination and source tips. */
export interface Commits {
  readonly beforeCommitId: string;
  readonly afterCommitId: string;
}

export interface DraftLocation {
  readonly filePath: string;
  readonly filePosition: number;
  readonly relativeFileVersion: "BEFORE" | "AFTER";
  /** The line as it read when the draft was written, to notice that it moved. */
  readonly lineText: string;
}

export type DraftTarget =
  | { readonly kind: "general" }
  | { readonly kind: "inline"; readonly location: DraftLocation }
  | {
      readonly kind: "reply";
      readonly inReplyTo: string;
      /** For the draft list only: who and what is being answered. */
      readonly replyTo: { readonly author: string; readonly excerpt: string };
    };

/**
 * failed: CodeCommit refused it, so it was not posted. unknown: no answer came
 * back, so it may have been posted; only a retry with the same token and
 * commits tells. moved: the PR's tip moved and the commented line is no
 * longer where the draft points.
 */
export interface DraftProblem {
  readonly kind: "failed" | "unknown" | "moved";
  readonly message: string;
}

export interface CommentDraft extends Commits {
  readonly id: string;
  /** clientRequestToken: the same token and parameters return the first post. */
  readonly token: string;
  readonly content: string;
  readonly createdAt: string;
  readonly target: DraftTarget;
  /** The commits the token was last sent with. */
  readonly sent?: Commits;
  readonly problem?: DraftProblem;
}

export function newDraft(
  content: string,
  target: DraftTarget,
  commits: Commits,
  now: Date = new Date(),
): CommentDraft {
  return {
    id: randomUUID(),
    token: randomUUID(),
    content,
    createdAt: now.toISOString(),
    target,
    beforeCommitId: commits.beforeCommitId,
    afterCommitId: commits.afterCommitId,
  };
}

/**
 * The last send may have posted it: no answer came back, or the run stopped
 * (a crash, a failed save) between sending and recording the outcome. Only a
 * retry with the same token and commits can tell, so nothing else may change.
 */
function unsettled(draft: CommentDraft): boolean {
  return (
    draft.problem?.kind === "unknown" || (draft.sent !== undefined && draft.problem === undefined)
  );
}

/** A draft whose last send got no answer cannot change until a retry settles it. */
export function canEdit(draft: CommentDraft): boolean {
  return !unsettled(draft);
}

/** New content, new token: the old token may have been sent with the old content. */
export function editDraft(draft: CommentDraft, content: string): CommentDraft {
  if (!canEdit(draft)) throw new Error("This draft may already be posted. Submit it again first.");
  const { sent: _sent, problem: _problem, ...rest } = draft;
  return { ...rest, content, token: randomUUID() };
}

/** The user saw the moved line and wants it posted at the same position anyway. */
export function postAnyway(draft: CommentDraft, tip: Commits): CommentDraft {
  if (draft.problem?.kind !== "moved") return draft;
  const { problem: _problem, ...rest } = draft;
  return { ...rest, ...tip };
}

const sameCommits = (a: Commits, b: Commits) =>
  a.beforeCommitId === b.beforeCommitId && a.afterCommitId === b.afterCommitId;

/**
 * Moves drafts written on an older tip onto `tip`. CodeCommit posts against
 * the current tip only (afterCommitId), so an inline draft whose line no
 * longer reads the same at its position is marked moved rather than posted on
 * whatever line is there now. `lineAt` reads a position on the new tip.
 */
export function reanchor(
  drafts: readonly CommentDraft[],
  tip: Commits,
  lineAt: (location: DraftLocation) => string | undefined,
): CommentDraft[] {
  return drafts.map((d) => {
    if (sameCommits(d, tip) || unsettled(d) || d.problem?.kind === "moved") {
      return d;
    }
    if (d.target.kind === "inline" && lineAt(d.target.location) !== d.target.location.lineText) {
      return {
        ...d,
        problem: {
          kind: "moved",
          message: "The pull request has new commits and this line changed.",
        },
      };
    }
    return { ...d, ...tip };
  });
}

type Blob = { readonly blobId?: string | undefined; readonly path?: string | undefined };
interface ChangedFile {
  readonly beforeBlob?: Blob | undefined;
  readonly afterBlob?: Blob | undefined;
}

/**
 * For reanchor: reads, on the new tip, the files that inline drafts written on
 * an older tip point at. A file the PR no longer changes reads as gone, so its
 * drafts are marked moved. Each blob is read once.
 */
export async function lineReader(
  drafts: readonly CommentDraft[],
  tip: Commits,
  files: readonly ChangedFile[],
  /** undefined for a file with no lines to comment on (binary). */
  readBlob: (blobId: string) => Promise<string | undefined>,
): Promise<(location: DraftLocation) => string | undefined> {
  const blobOf = (l: DraftLocation) => {
    const side = (f: ChangedFile) =>
      l.relativeFileVersion === "BEFORE" ? f.beforeBlob : f.afterBlob;
    return files.map(side).find((b) => b?.path === l.filePath)?.blobId;
  };
  const texts = new Map<string, string[]>();
  for (const d of drafts) {
    if (d.target.kind !== "inline" || sameCommits(d, tip)) continue;
    const blobId = blobOf(d.target.location);
    if (blobId && !texts.has(blobId))
      texts.set(blobId, (await readBlob(blobId))?.split("\n") ?? []);
  }
  return (l) => {
    const blobId = blobOf(l);
    return blobId ? texts.get(blobId)?.[l.filePosition - 1] : undefined;
  };
}

/** Posts one draft: PostCommentForPullRequest, or PostCommentReply for a reply. */
type PostDraft = (draft: CommentDraft, commits: Commits, token: string) => Promise<void>;

export interface SubmitDeps {
  readonly post: PostDraft;
  /**
   * Persists what is left; called before and after every post. It may return
   * the list as saved, with another lazycc's changes merged in (draftStorage).
   */
  readonly save: (drafts: readonly CommentDraft[]) => Promise<readonly CommentDraft[] | void>;
  readonly progress?: (done: number, total: number) => void;
}

export interface SubmitResult {
  readonly remaining: readonly CommentDraft[];
  readonly posted: number;
  /** The draft that stopped the run, with its problem set. */
  readonly stopped?: CommentDraft;
}

/**
 * Posts the drafts one at a time in order, as CodeCommit has no call that
 * posts several. Each posted draft leaves the list at once, so a crash never
 * posts it again; the first failure stops the run (the same credentials,
 * permissions or throttling would fail the rest). Moved drafts are skipped.
 * A draft another lazycc changed or posted meanwhile is left to it.
 */
export async function submitDrafts(
  drafts: readonly CommentDraft[],
  deps: SubmitDeps,
): Promise<SubmitResult> {
  let remaining: readonly CommentDraft[] = [...drafts];
  const save = async (list: readonly CommentDraft[]) => {
    remaining = (await deps.save(list)) ?? list;
  };
  const queue = drafts.filter((d) => d.problem?.kind !== "moved").map((d) => d.id);
  let posted = 0;
  for (const id of queue) {
    deps.progress?.(posted, queue.length);
    const current = remaining.find((d) => d.id === id);
    if (!current || current.problem?.kind === "moved") continue;
    // A token is only reused with the commits it was sent with: an unsettled
    // send is retried as it was; otherwise new commits take a new token.
    const retry = unsettled(current);
    const from = (retry && current.sent) || current;
    const commits: Commits = {
      beforeCommitId: from.beforeCommitId,
      afterCommitId: from.afterCommitId,
    };
    const token =
      current.sent && !retry && !sameCommits(current.sent, current) ? randomUUID() : current.token;
    const draft: CommentDraft = { ...current, token, sent: commits };
    await save(replace(remaining, draft));
    // Another lazycc changed it first (sent, edited, posted): leave it.
    if (
      !sameDraft(
        remaining.find((d) => d.id === id),
        draft,
      )
    )
      continue;
    try {
      await deps.post(draft, commits, token);
    } catch (error) {
      const problem = describeFailure(error);
      // A refused retry says nothing of the send before it, which may have
      // landed: the draft stays unsettled, or new commits would post it twice.
      const stopped: CommentDraft = {
        ...draft,
        problem: retry ? { kind: "unknown", message: problem.message } : problem,
      };
      await save(replace(remaining, stopped));
      return { remaining, posted, stopped };
    }
    posted++;
    await save(remaining.filter((d) => d.id !== id));
  }
  deps.progress?.(posted, queue.length);
  return { remaining, posted };
}

/** The commits a comment is posted against, or undefined when the PR has none. */
export function tipOf(pr: PullRequest | null | undefined): Commits | undefined {
  const t = pr?.pullRequestTargets?.[0];
  return t?.destinationCommit && t.sourceCommit
    ? { beforeCommitId: t.destinationCommit, afterCommitId: t.sourceCommit }
    : undefined;
}

/** Where an inline draft is posted: its location without the line text kept to notice moves. */
function inlineLocation({
  lineText: _lineText,
  ...location
}: DraftLocation): Omit<DraftLocation, "lineText"> {
  return location;
}

type DraftService = Pick<
  ReviewService,
  "getPullRequestDetail" | "getBlobContent" | "postComment" | "postCommentReply"
>;

/**
 * Posts a PR's drafts, from the review screen's S or `lazycc pr drafts --submit`.
 * CodeCommit posts against the current tip only, so the PR is read first and
 * drafts written on an older tip are moved onto it (reanchor). `current` is
 * read after the PR, so drafts added while it loads are posted too.
 */
export async function postPullRequestDrafts(input: {
  readonly service: DraftService;
  readonly repository: string;
  readonly pullRequestId: string;
  readonly current: () => readonly CommentDraft[];
  readonly save: SubmitDeps["save"];
  readonly progress?: SubmitDeps["progress"];
  /**
   * Called with the tip the drafts are posted on, before any is, and the PR as
   * read then: its lastActivityDate is what the user's own posts follow (spec: 未読).
   */
  readonly onTip?: (tip: Commits, pr: PullRequest) => void;
}): Promise<SubmitResult> {
  const { service, repository, pullRequestId } = input;
  const detail = await service.getPullRequestDetail(pullRequestId, repository);
  const tip = tipOf(detail.pullRequest);
  if (!tip) throw new Error("The pull request has no commits to comment on.");
  input.onTip?.(tip, detail.pullRequest);
  const lineAt = await lineReader(input.current(), tip, detail.differences, async (blobId) => {
    const blob = await service.getBlobContent(repository, blobId);
    return "text" in blob ? blob.text : undefined;
  });
  // Read again, not reused: saving a list without a draft added while the
  // blobs loaded would discard that draft.
  const anchored = reanchor(input.current(), tip, lineAt);
  return submitDrafts((await input.save(anchored)) ?? anchored, {
    save: input.save,
    ...(input.progress ? { progress: input.progress } : {}),
    post: async (draft, on, token) => {
      const { target, content } = draft;
      if (target.kind === "reply") {
        await service.postCommentReply({
          inReplyTo: target.inReplyTo,
          content,
          clientRequestToken: token,
        });
        return;
      }
      await service.postComment({
        pullRequestId,
        repositoryName: repository,
        ...on,
        content,
        clientRequestToken: token,
        ...(target.kind === "inline" ? { location: inlineLocation(target.location) } : {}),
      });
    },
  });
}

function replace(list: readonly CommentDraft[], draft: CommentDraft): CommentDraft[] {
  return list.map((d) => (d.id === draft.id ? draft : d));
}

/**
 * An answer from CodeCommit below 500, no credentials to sign with, or an
 * error raised before the request left (aws/review.ts) means it was not posted. Anything else (a timeout, a dropped connection, a server
 * error) may have posted it.
 */
export function describeFailure(error: unknown): DraftProblem {
  const message =
    explainAwsError(error, undefined) ?? (error instanceof Error ? error.message : String(error));
  const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata
    ?.httpStatusCode;
  const refused =
    (typeof status === "number" && status < 500) ||
    (error instanceof Error && isCredentialError(error)) ||
    wasNotSent(error);
  return refused ? { kind: "failed", message } : { kind: "unknown", message };
}

/**
 * Drafts as read from drafts.json. Anything that is not exactly a draft of
 * this version (another lazycc version's shape, extra fields, a hand edit) is
 * left out, not guessed at: posting it without what this version cannot read
 * could post something else. draftStorage keeps such entries on disk.
 */
export function parseDrafts(raw: unknown): CommentDraft[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item: unknown) => {
    const d = exactDraft(item);
    return d ? [d] : [];
  });
}

function exactDraft(item: unknown): CommentDraft | undefined {
  const d = asDraft(item);
  return d && isDeepStrictEqual(d, item) ? d : undefined;
}

/** How many entries of a PR's value in drafts.json parseDrafts leaves out. */
function unread(raw: unknown): number {
  if (raw === undefined) return 0;
  return Array.isArray(raw) ? raw.filter((item: unknown) => !exactDraft(item)).length : 1;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function asCommits(v: unknown): Commits | undefined {
  if (!isObj(v) || !isStr(v["beforeCommitId"]) || !isStr(v["afterCommitId"])) return undefined;
  return { beforeCommitId: v["beforeCommitId"], afterCommitId: v["afterCommitId"] };
}

function asTarget(v: unknown): DraftTarget | undefined {
  if (!isObj(v)) return undefined;
  if (v["kind"] === "general") return { kind: "general" };
  if (v["kind"] === "inline") {
    const l = v["location"];
    if (
      !isObj(l) ||
      !isStr(l["filePath"]) ||
      !Number.isInteger(l["filePosition"]) ||
      (l["relativeFileVersion"] !== "BEFORE" && l["relativeFileVersion"] !== "AFTER") ||
      typeof l["lineText"] !== "string"
    ) {
      return undefined;
    }
    return {
      kind: "inline",
      location: {
        filePath: l["filePath"],
        filePosition: l["filePosition"] as number,
        relativeFileVersion: l["relativeFileVersion"],
        lineText: l["lineText"],
      },
    };
  }
  if (v["kind"] === "reply") {
    const r = v["replyTo"];
    if (!isStr(v["inReplyTo"]) || !isObj(r)) return undefined;
    if (typeof r["author"] !== "string" || typeof r["excerpt"] !== "string") return undefined;
    return {
      kind: "reply",
      inReplyTo: v["inReplyTo"],
      replyTo: { author: r["author"], excerpt: r["excerpt"] },
    };
  }
  return undefined;
}

function asProblem(v: unknown): DraftProblem | undefined {
  if (!isObj(v) || typeof v["message"] !== "string") return undefined;
  const kind = v["kind"];
  if (kind !== "failed" && kind !== "unknown" && kind !== "moved") return undefined;
  return { kind, message: v["message"] };
}

function asDraft(v: unknown): CommentDraft | undefined {
  if (!isObj(v)) return undefined;
  const commits = asCommits(v);
  const target = asTarget(v["target"]);
  const { id, token, content, createdAt } = v;
  if (!commits || !target || !isStr(id) || !isStr(token) || !isStr(content) || !isStr(createdAt)) {
    return undefined;
  }
  const sent = v["sent"] === undefined ? undefined : asCommits(v["sent"]);
  const problem = v["problem"] === undefined ? undefined : asProblem(v["problem"]);
  if (sent === undefined && v["sent"] !== undefined) return undefined;
  if (problem === undefined && v["problem"] !== undefined) return undefined;
  return {
    id,
    token,
    content,
    createdAt,
    target,
    ...commits,
    ...(sent ? { sent } : {}),
    ...(problem ? { problem } : {}),
  };
}

const canonical = (d: CommentDraft | undefined) => (d ? JSON.stringify(asDraft(d)) : "");
const sameDraft = (a: CommentDraft | undefined, b: CommentDraft | undefined) =>
  canonical(a) === canonical(b);

/**
 * A three-way merge by draft id, for two lazycc processes on one PR. `base` is
 * what this process last read or wrote, `mine` what it wants now, `disk` what
 * is on disk now. A draft only one side changed takes that side's version; a
 * draft both changed keeps the disk's, which may record a send, so a draft
 * posted elsewhere is never brought back and never posted again from here.
 * The disk's order is kept; drafts new here go last.
 */
export function mergeDrafts(
  base: readonly CommentDraft[],
  mine: readonly CommentDraft[],
  disk: readonly CommentDraft[],
): CommentDraft[] {
  const byId = (list: readonly CommentDraft[]) => new Map(list.map((d) => [d.id, d]));
  const b = byId(base);
  const m = byId(mine);
  const d = byId(disk);
  const ids = [...d.keys(), ...[...m.keys()].filter((id) => !d.has(id))];
  return ids.flatMap((id) => {
    const theirs = d.get(id);
    const ours = m.get(id);
    const was = b.get(id);
    const pick = sameDraft(ours, was) || !sameDraft(theirs, was) ? theirs : ours;
    return pick ? [pick] : [];
  });
}

/**
 * A PR's drafts as read or saved. `hidden` counts the entries kept on disk
 * that this version does not read; `setAside` is where a corrupt drafts.json
 * was moved (DraftsRead).
 */
export interface StoredDrafts {
  readonly drafts: CommentDraft[];
  readonly hidden: number;
  readonly setAside?: string;
}

/** A PR's drafts on disk, by draftKey, for the review screen. */
export interface DraftStorage {
  load(key: string): Promise<StoredDrafts>;
  /** Returns the drafts as saved, which may hold another process's changes. */
  save(key: string, drafts: readonly CommentDraft[]): Promise<StoredDrafts>;
}

/**
 * What a PR's drafts are kept under, besides the region. PR ids are unique per
 * account and region only, so without the account a user who reviews in two
 * accounts would be offered, and could post, one PR's drafts on another's.
 * The author's ARN names the account that owns the PR.
 */
export function draftKey(pr: {
  readonly pullRequestId?: string | undefined;
  readonly authorArn?: string | undefined;
}): string {
  return `${accountOf(pr.authorArn)}/${pr.pullRequestId ?? ""}`;
}

/**
 * drafts.json, keyed like seen.json: `${region}/${account}/${id}`. Each save
 * merges with what another lazycc wrote since this one last read the key.
 * Entries this version does not read stay where they are on disk, as the
 * lazycc that wrote them (npx may run an older one) still owns them.
 */
export function draftStorage(store: LocalState["drafts"], region: string): DraftStorage {
  const base = new Map<string, readonly CommentDraft[]>();
  const stored = (key: string, read: DraftsRead<unknown>): StoredDrafts => {
    const drafts = parseDrafts(read.value);
    base.set(key, drafts);
    const hidden = unread(read.value);
    return { drafts, hidden, ...(read.setAside ? { setAside: read.setAside } : {}) };
  };
  return {
    load: async (key) => stored(key, await store.get(`${region}/${key}`)),
    async save(key, drafts) {
      const was = base.get(key) ?? [];
      const read = await store.update(`${region}/${key}`, (disk) => {
        if (disk !== undefined && !Array.isArray(disk)) {
          throw new Error("another lazycc version wrote this PR's drafts");
        }
        const merged = new Map(mergeDrafts(was, drafts, parseDrafts(disk)).map((d) => [d.id, d]));
        const next: unknown[] = [];
        for (const item of disk ?? []) {
          const d = exactDraft(item);
          if (!d) next.push(item);
          else if (merged.has(d.id)) {
            next.push(merged.get(d.id));
            merged.delete(d.id);
          }
        }
        return [...next, ...merged.values()];
      });
      return stored(key, read);
    },
  };
}

/** What carryDrafts moved; `replies` of them became general comments. */
export interface Carried {
  readonly carried: number;
  readonly replies: number;
  /** Removing them from the closed PR failed, so a copy is still there. */
  readonly kept?: true;
}

/**
 * A reopen opens a new PR with a new id (spec: PR の再オープン), so the closed
 * PR's drafts, kept under its key, move to the new PR's (or to the open PR from
 * the same branches). A reply answers a comment on the closed PR, which the new
 * PR does not have, so it becomes a general comment quoting what it answered.
 * What was sent for the old PR is forgotten: a retry with the same token for
 * another PR would be refused, and a comment that reached the closed PR is
 * not on the new one. Entries this version does not read stay under the old key.
 */
export async function carryDrafts(
  storage: DraftStorage,
  fromKey: string,
  toKey: string,
  fromId: string,
): Promise<Carried> {
  const { drafts } = await storage.load(fromKey);
  if (drafts.length === 0) return { carried: 0, replies: 0 };
  // Loaded first so the merge on save keeps the drafts the target already has.
  const target = await storage.load(toKey);
  await storage.save(toKey, [...target.drafts, ...drafts.map((d) => carryDraft(d, fromId))]);
  const kept = await storage.save(fromKey, []).then(
    () => false,
    () => true,
  );
  return {
    carried: drafts.length,
    replies: drafts.filter((d) => d.target.kind === "reply").length,
    ...(kept ? { kept: true as const } : {}),
  };
}

function carryDraft(draft: CommentDraft, fromId: string): CommentDraft {
  const { sent: _sent, problem, target, content, ...rest } = draft;
  const moved = problem?.kind === "moved" ? { problem } : {};
  if (target.kind !== "reply") return { ...rest, target, content, token: randomUUID(), ...moved };
  const { author, excerpt } = target.replyTo;
  return {
    ...rest,
    target: { kind: "general" },
    content: `> ${author} on #${fromId}: ${excerpt.replace(/\s+/g, " ")}\n\n${content}`,
    token: randomUUID(),
  };
}

export function describeCarried(
  { carried, replies, kept }: Carried,
  from: string,
  to: string,
): string {
  const moved = `Moved ${carried} draft${carried === 1 ? "" : "s"} from #${from} to #${to}.`;
  const quoted =
    replies === 0
      ? ""
      : replies === 1
        ? ` 1 reply to a comment on #${from} is now a general comment quoting it.`
        : ` ${replies} replies to comments on #${from} are now general comments quoting them.`;
  return `${moved}${quoted}${kept ? ` A copy is still on #${from}: delete it there.` : ""}`;
}
