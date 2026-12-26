import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type {
  GitHubAccountDto,
  GitHubRepositoryDto,
  GitHubStatusDto,
} from '@claude-remote-manager/shared-types';
import { hasAppMarker, withAppMarker } from './app-marker';
import { GitHubApiError, GitHubNotConfiguredError } from './github-errors';
import { GitHubHttp } from './github-http';
import type { GitHubToken } from './github-token';

/** OAuth scopes of the owner's token the app needs (`gh auth login` asks for them). */
export const REQUIRED_SCOPES = ['repo', 'workflow', 'read:org'] as const;

/** Host of clone URLs of GitHub repositories. */
export const GITHUB_HOST = 'github.com';

/** How long the repository list and the accounts are cached. */
export const LIST_CACHE_MS = 60_000;

/** `https://github.com/<owner>/<name>.git`. */
export function githubCloneUrl(owner: string, name: string): string {
  return `https://${GITHUB_HOST}/${owner}/${name}.git`;
}

/**
 * `owner/name` of an https clone URL on github.com, or `null` for other
 * URLs (ssh, other hosts, local paths).
 */
export function githubFullName(url: string | null): string | null {
  if (!url) {
    return null;
  }
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(
    url,
  );
  return match ? `${match[1]}/${match[2]}` : null;
}

/** A repository the owner can access. */
export type GitHubRepository = Omit<
  GitHubRepositoryDto,
  'registeredRepositoryId'
>;

export interface RepositoryListing {
  repositories: GitHubRepository[];
  fetchedAt: Date;
}

/** The owner's login and where they can create repositories. */
export interface GitHubAccounts {
  login: string;
  /** OAuth scopes of the token (`X-OAuth-Scopes`); `null` if not reported. */
  scopes: string[] | null;
  /** The owner's account first, then their organizations. */
  accounts: GitHubAccountDto[];
}

/** Ways GitHub merges a pull request. */
export type MergeMethod = 'rebase' | 'squash' | 'merge';

/**
 * The order automerge tries (the owner's choice): rebase, else squash, a
 * merge commit only when neither is possible.
 */
export const MERGE_METHODS: readonly MergeMethod[] = [
  'rebase',
  'squash',
  'merge',
];

/** What {@link GitHubService.mergePullRequest} did. */
export type MergeResult =
  | { kind: 'merged'; method: MergeMethod }
  /** Added to the merge queue (`already`: it was in it with this head). */
  | ({ kind: 'queued'; already: boolean } & MergeQueueEntryInfo);

/** A pull request's entry in a merge queue. */
export interface MergeQueueEntryInfo {
  /** 1-based place in the queue, `null` if GitHub did not say. */
  position: number | null;
  /** GitHub's `MergeQueueEntryState` (`QUEUED`, `AWAITING_CHECKS`, ...). */
  state: string | null;
  /** The commit the queue tests (its merge group), when known. */
  groupSha: string | null;
  /** When GitHub added it (GitHub's clock), when known. */
  enqueuedAt: Date | null;
}

/** See {@link GitHubService.mergeQueueState}. */
export interface MergeQueueState {
  /** The entry while the pull request is in a merge queue. */
  entry: MergeQueueEntryInfo | null;
  /** The latest removal from a merge queue, if any. */
  lastRemoval: {
    at: Date;
    /** GitHub's reason, e.g. `CI_FAILURE`, `MERGE_CONFLICT`, `MANUAL`. */
    reason: string | null;
    /** The pull request's head commit when it was removed. */
    headSha: string | null;
  } | null;
}

export interface PullRequestInfo {
  number: number;
  url: string;
  title: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  headBranch: string;
  /** Head commit; `null` if GitHub did not say. */
  headSha: string | null;
  baseBranch: string;
  createdAt: Date;
  closedAt: Date | null;
  mergedAt: Date | null;
  /**
   * The commit the merge put on the base branch; `null` unless merged (or
   * GitHub did not say).
   */
  mergeCommitSha: string | null;
  /**
   * GitHub reports merge conflicts with the base branch (`mergeable_state`
   * `dirty`); `null` while GitHub has not computed it (or did not say).
   */
  mergeConflict: boolean | null;
}

export interface CreatePullRequestInput {
  title: string;
  body: string;
  head: string;
  base: string;
  draft?: boolean;
}

export interface CreatedRepository {
  id: number;
  owner: string;
  name: string;
  defaultBranch: string | null;
  htmlUrl: string;
}

interface RawRepository {
  id: number;
  name: string;
  full_name: string;
  owner: { login: string };
  private: boolean;
  archived?: boolean;
  default_branch?: string | null;
  description?: string | null;
  pushed_at?: string | null;
  html_url: string;
}

interface RawPullRequest {
  number: number;
  html_url: string;
  title: string;
  state: 'open' | 'closed';
  draft?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  closed_at?: string | null;
  created_at: string;
  head: { ref: string; sha?: string };
  base: { ref: string };
  /** Only in the answer for a single pull request. */
  mergeable?: boolean | null;
  mergeable_state?: string;
}

/** A review thread of a pull request (GraphQL). */
export interface ReviewThreadInfo {
  /** GraphQL node ID. */
  id: string;
  resolved: boolean;
  /**
   * REST ID of its first (root) comment: GitHub takes replies only to
   * that one ("Replies to replies are not supported").
   */
  rootCommentId: number;
  /**
   * When the last comment not written by the app itself (by the owner's
   * login, GraphQL `viewerDidAuthor`, and with the app's marker, see
   * `app-marker.ts`) appeared:
   * per comment the latest of `createdAt`, `publishedAt` (a comment of a
   * review is created when written, published when the review is
   * submitted) and `lastEditedAt`. `null` (fail closed) when there is
   * none, GitHub did not list every comment, or any comment lacks what
   * this needs.
   */
  lastOtherCommentAt: Date | null;
}

/** The latest push to a branch, as GitHub's repository activity lists it. */
export interface BranchPush {
  /** Commit the branch points to after the push. */
  after: string;
  /** When GitHub received it. */
  at: Date;
}

/** Pages of 100 review threads searched at most for a comment. */
export const MAX_REVIEW_THREAD_PAGES = 5;

const REVIEW_THREAD_LOOKUP_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          comments(first: 100) {
            totalCount
            nodes { databaseId body createdAt publishedAt lastEditedAt viewerDidAuthor }
          }
        }
      }
    }
  }
}`;

const RESOLVE_REVIEW_THREAD_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

const MERGE_QUEUE_ENTRY_FIELDS = 'position state enqueuedAt headCommit { oid }';

const MERGE_QUEUE_LOOKUP_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      headRefOid
      isInMergeQueue
      mergeQueueEntry { ${MERGE_QUEUE_ENTRY_FIELDS} }
    }
  }
}`;

const ENQUEUE_PULL_REQUEST_MUTATION = `mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
  enqueuePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid }) {
    mergeQueueEntry { ${MERGE_QUEUE_ENTRY_FIELDS} }
  }
}`;

const MERGE_QUEUE_STATE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      isInMergeQueue
      mergeQueueEntry { ${MERGE_QUEUE_ENTRY_FIELDS} }
      timelineItems(last: 1, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        nodes {
          ... on RemovedFromMergeQueueEvent { createdAt reason beforeCommit { oid } }
        }
      }
    }
  }
}`;

interface RawMergeQueueEntry {
  position?: number | null;
  state?: string | null;
  enqueuedAt?: string | null;
  headCommit?: { oid?: string | null } | null;
}

interface GraphQLResponse<T> {
  data?: T | null;
  errors?: { message?: string }[];
}

type RawThreadLookup = GraphQLResponse<{
  repository?: {
    pullRequest?: {
      reviewThreads?: {
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
        nodes?: ({
          id?: string;
          isResolved?: boolean;
          comments?: {
            totalCount?: number;
            nodes?: ({
              databaseId?: number | null;
              body?: string | null;
              createdAt?: string | null;
              publishedAt?: string | null;
              lastEditedAt?: string | null;
              viewerDidAuthor?: boolean;
            } | null)[];
          };
        } | null)[];
      };
    } | null;
  } | null;
}>;

interface RawActivity {
  activity_type?: string;
  after?: string;
  ref?: string;
  timestamp?: string;
}

type RawMergeQueueLookup = GraphQLResponse<{
  repository?: {
    pullRequest?: {
      id?: string;
      headRefOid?: string;
      isInMergeQueue?: boolean;
      mergeQueueEntry?: RawMergeQueueEntry | null;
    } | null;
  } | null;
}>;

type RawEnqueue = GraphQLResponse<{
  enqueuePullRequest?: {
    mergeQueueEntry?: RawMergeQueueEntry | null;
  } | null;
}>;

type RawMergeQueueState = GraphQLResponse<{
  repository?: {
    pullRequest?: {
      isInMergeQueue?: boolean;
      mergeQueueEntry?: RawMergeQueueEntry | null;
      timelineItems?: {
        nodes?: ({
          createdAt?: string | null;
          reason?: string | null;
          beforeCommit?: { oid?: string | null } | null;
        } | null)[];
      } | null;
    } | null;
  } | null;
}>;

type RawResolveThread = GraphQLResponse<{
  resolveReviewThread?: {
    thread?: { id?: string; isResolved?: boolean } | null;
  } | null;
}>;

/**
 * See {@link ReviewThreadInfo.lastOtherCommentAt}: anything incomplete or
 * malformed gives `null`, never a skipped comment.
 */
function lastOtherCommentAt(comments: {
  totalCount?: number;
  nodes?: ({
    body?: string | null;
    createdAt?: string | null;
    publishedAt?: string | null;
    lastEditedAt?: string | null;
    viewerDidAuthor?: boolean;
  } | null)[];
}): Date | null {
  const nodes = comments.nodes ?? [];
  if (comments.totalCount !== nodes.length) {
    return null;
  }
  let latest: number | null = null;
  for (const comment of nodes) {
    if (!comment || typeof comment.viewerDidAuthor !== 'boolean') {
      return null;
    }
    if (comment.viewerDidAuthor && hasAppMarker(comment.body)) {
      continue;
    }
    const created = Date.parse(comment.createdAt ?? '');
    const published = Date.parse(comment.publishedAt ?? '');
    const edited =
      comment.lastEditedAt == null ? null : Date.parse(comment.lastEditedAt);
    if (
      !Number.isFinite(created) ||
      !Number.isFinite(published) ||
      (edited !== null && !Number.isFinite(edited))
    ) {
      return null;
    }
    const time = Math.max(created, published, edited ?? created);
    latest = latest === null ? time : Math.max(latest, time);
  }
  return latest === null ? null : new Date(latest);
}

/**
 * The data of a GraphQL answer; GitHub reports errors (also missing
 * permissions) with status 200 in `errors`.
 */
function graphqlData<T>(response: GraphQLResponse<T>, what: string): T {
  const message = response?.errors?.find((error) => error?.message)?.message;
  if (response?.errors?.length || !response?.data) {
    throw new Error(`GitHub did not ${what}${message ? `: ${message}` : ''}`);
  }
  return response.data;
}

function validDate(value: unknown): Date | null {
  if (typeof value !== 'string') {
    return null;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function shaOrNull(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
    ? value
    : null;
}

function queueEntry(
  raw: RawMergeQueueEntry | null | undefined,
): MergeQueueEntryInfo {
  return {
    position:
      typeof raw?.position === 'number' && Number.isSafeInteger(raw.position)
        ? raw.position
        : null,
    state: typeof raw?.state === 'string' ? raw.state : null,
    groupSha: shaOrNull(raw?.headCommit?.oid),
    enqueuedAt: validDate(raw?.enqueuedAt),
  };
}

/**
 * GitHub refuses a direct merge because the base branch requires a merge
 * queue (a branch rule or ruleset: 405 "... must be made through the merge
 * queue").
 */
export function mergeQueueRequired(error: unknown): boolean {
  return (
    error instanceof GitHubApiError &&
    error.githubStatus === 405 &&
    /merge queue/i.test(error.message)
  );
}

/** `owner/name` with both parts URL-encoded. */
function repoPath(fullName: string): string {
  return fullName.split('/').map(encodeURIComponent).join('/');
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toPullRequest(raw: RawPullRequest): PullRequestInfo {
  return {
    number: raw.number,
    url: raw.html_url,
    title: raw.title,
    state: raw.merged_at ? 'merged' : raw.state,
    draft: raw.draft ?? false,
    headBranch: raw.head.ref,
    headSha:
      typeof raw.head.sha === 'string' && /^[0-9a-f]{40}$/.test(raw.head.sha)
        ? raw.head.sha
        : null,
    baseBranch: raw.base.ref,
    createdAt: new Date(raw.created_at),
    closedAt: raw.closed_at ? new Date(raw.closed_at) : null,
    mergedAt: raw.merged_at ? new Date(raw.merged_at) : null,
    // Before the merge GitHub names a test merge commit: only kept after.
    mergeCommitSha:
      raw.merged_at &&
      typeof raw.merge_commit_sha === 'string' &&
      /^[0-9a-f]{40}$/.test(raw.merge_commit_sha)
        ? raw.merge_commit_sha
        : null,
    mergeConflict: mergeConflict(raw),
  };
}

function toRepository(raw: RawRepository): GitHubRepository {
  return {
    id: raw.id,
    owner: raw.owner.login,
    name: raw.name,
    fullName: raw.full_name,
    private: raw.private,
    archived: raw.archived ?? false,
    defaultBranch: raw.default_branch ?? null,
    description: raw.description ?? null,
    pushedAt: raw.pushed_at ?? null,
    htmlUrl: raw.html_url,
  };
}

/**
 * GitHub as the owner: every call authenticates with the owner's own token
 * (their `gh` login, see {@link GitHubToken}), so the app sees what they
 * can see and acts as them.
 */
@Injectable()
export class GitHubService implements OnApplicationBootstrap {
  private readonly logger = new Logger(GitHubService.name);
  private accountsCache: {
    at: number;
    value: Promise<GitHubAccounts>;
  } | null = null;
  private listingCache: {
    at: number;
    value: Promise<RepositoryListing>;
  } | null = null;

  /**
   * @param tokens the owner's token; `null` when GitHub is off (tests,
   * development without `gh`).
   */
  constructor(
    readonly tokens: GitHubToken | null,
    private readonly http: GitHubHttp,
    private readonly now: () => number = Date.now,
  ) {
    // A refused token (e.g. after a new `gh auth login`) is read again.
    http.onUnauthorized = () => tokens?.invalidate();
  }

  get configured(): boolean {
    return this.tokens !== null;
  }

  /** Throws a clear error when GitHub is off. */
  requireConfigured(): void {
    if (!this.configured) {
      throw new GitHubNotConfiguredError();
    }
  }

  /** The owner's token (throws when `gh` is not logged in). */
  async token(): Promise<string> {
    this.requireConfigured();
    return (this.tokens as GitHubToken).get();
  }

  /**
   * The owner's login, the token's scopes and what is missing, and how
   * many repositories they can access; `refresh` bypasses the caches.
   * Never fails: problems are part of the answer.
   */
  async status(refresh = false): Promise<GitHubStatusDto> {
    const base: GitHubStatusDto = {
      configured: this.configured,
      problem: null,
      login: null,
      scopes: null,
      missingScopes: [],
      accounts: [],
      repositoryCount: null,
      error: null,
    };
    if (!this.configured) {
      return { ...base, problem: 'GitHub is off' };
    }
    try {
      if (refresh) {
        this.tokens?.invalidate();
      }
      const accounts = await this.accounts(refresh);
      const listing = await this.listing(refresh);
      return {
        ...base,
        login: accounts.login,
        scopes: accounts.scopes,
        missingScopes: missingScopes(accounts.scopes),
        accounts: accounts.accounts,
        repositoryCount: listing.repositories.length,
      };
    } catch (error) {
      if (error instanceof GitHubNotConfiguredError) {
        return { ...base, problem: errorText(error) };
      }
      return { ...base, error: errorText(error) };
    }
  }

  /**
   * The owner's login and the accounts they can create repositories in:
   * their own and their organizations (cached for a minute).
   */
  accounts(refresh = false): Promise<GitHubAccounts> {
    if (
      refresh ||
      !this.accountsCache ||
      this.now() - this.accountsCache.at > LIST_CACHE_MS
    ) {
      const value = this.fetchAccounts();
      this.accountsCache = { at: this.now(), value };
      value.catch(() => {
        if (this.accountsCache?.value === value) {
          this.accountsCache = null;
        }
      });
    }
    return this.accountsCache.value;
  }

  /**
   * All repositories the owner can access: their own, as collaborator and
   * through their organizations (cached for a minute).
   */
  listing(refresh = false): Promise<RepositoryListing> {
    this.requireConfigured();
    if (
      refresh ||
      !this.listingCache ||
      this.now() - this.listingCache.at > LIST_CACHE_MS
    ) {
      const value = this.fetchListing();
      this.listingCache = { at: this.now(), value };
      value.catch(() => {
        if (this.listingCache?.value === value) {
          this.listingCache = null;
        }
      });
    }
    return this.listingCache.value;
  }

  /** A repository the owner can access, by GitHub ID. */
  async findRepository(id: number): Promise<GitHubRepository | null> {
    const cached = (await this.listing()).repositories.find(
      (repository) => repository.id === id,
    );
    if (cached) {
      return cached;
    }
    return (
      (await this.listing(true)).repositories.find(
        (repository) => repository.id === id,
      ) ?? null
    );
  }

  /**
   * Creates a pull request. If one exists already for the head branch,
   * returns that one (`existing: true`).
   */
  async createPullRequest(
    fullName: string,
    input: CreatePullRequestInput,
  ): Promise<PullRequestInfo & { existing: boolean }> {
    // GitHub also has to read the head and base refs for the token
    // ("not all refs are readable" without contents: read).
    const token = await this.token();
    try {
      const response = await this.http.request<RawPullRequest>({
        method: 'POST',
        path: `/repos/${repoPath(fullName)}/pulls`,
        token,
        body: {
          title: input.title,
          body: input.body,
          head: input.head,
          base: input.base,
          draft: input.draft ?? false,
          maintainer_can_modify: true,
        },
      });
      return { ...toPullRequest(response.data), existing: false };
    } catch (error) {
      if (
        error instanceof GitHubApiError &&
        error.githubStatus === 422 &&
        error.details.some((detail) => /already exists/i.test(detail))
      ) {
        const owner = fullName.split('/')[0];
        const open = await this.http.request<RawPullRequest[]>({
          path: `/repos/${repoPath(fullName)}/pulls`,
          token,
          query: { head: `${owner}:${input.head}`, state: 'open' },
        });
        if (open.data[0]) {
          return { ...toPullRequest(open.data[0]), existing: true };
        }
      }
      if (
        error instanceof GitHubApiError &&
        error.githubStatus === 422 &&
        error.details.some((detail) => /^head\b/i.test(detail))
      ) {
        throw new GitHubApiError(
          422,
          `The branch ${input.head} does not exist on GitHub; push it first`,
        );
      }
      throw error;
    }
  }

  async getPullRequest(
    fullName: string,
    number: number,
  ): Promise<PullRequestInfo> {
    const token = await this.token();
    const response = await this.http.request<RawPullRequest>({
      path: `/repos/${repoPath(fullName)}/pulls/${number}`,
      token,
    });
    return toPullRequest(response.data);
  }

  /** The commit a branch of the repository points at on GitHub. */
  async branchCommit(fullName: string, branch: string): Promise<string> {
    const token = await this.token();
    const response = await this.http.request<{
      object?: { sha?: string };
    }>({
      path: `/repos/${repoPath(fullName)}/git/ref/heads/${branch
        .split('/')
        .map(encodeURIComponent)
        .join('/')}`,
      token,
    });
    const sha = response.data?.object?.sha;
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
      throw new Error(`GitHub named no commit for the branch ${branch}`);
    }
    return sha;
  }

  /**
   * Pull requests (open, closed and merged) whose head is `branch` of the
   * repository itself (not of a fork), newest first, at most 100.
   */
  async pullRequestsFrom(
    fullName: string,
    branch: string,
  ): Promise<PullRequestInfo[]> {
    const token = await this.token();
    const owner = fullName.split('/')[0];
    const response = await this.http.request<RawPullRequest[]>({
      path: `/repos/${repoPath(fullName)}/pulls`,
      token,
      query: { head: `${owner}:${branch}`, state: 'all', per_page: 100 },
    });
    return response.data.map(toPullRequest);
  }

  /**
   * Open pull requests whose base is `branch` (deleting the branch would
   * close them), at most 100.
   */
  async openPullRequestsInto(
    fullName: string,
    branch: string,
  ): Promise<PullRequestInfo[]> {
    const token = await this.token();
    const response = await this.http.request<RawPullRequest[]>({
      path: `/repos/${repoPath(fullName)}/pulls`,
      token,
      query: { base: branch, state: 'open', per_page: 100 },
    });
    return response.data.map(toPullRequest);
  }

  /**
   * The review thread of a pull request that contains the review comment
   * `commentId` (its REST ID, GraphQL's `databaseId`; one of its first 100
   * comments), through GraphQL (REST knows no threads). `null` when no
   * thread of this pull request has it. Uses a token
   * with `pull_requests: write`, the one {@link resolveReviewThread} and
   * {@link replyToReviewComment} need as well.
   */
  async findReviewThread(
    fullName: string,
    number: number,
    commentId: number,
  ): Promise<ReviewThreadInfo | null> {
    const token = await this.token();
    const [owner, name] = fullName.split('/');
    let after: string | null = null;
    for (let page = 0; page < MAX_REVIEW_THREAD_PAGES; page++) {
      const response: { data: RawThreadLookup } =
        await this.http.request<RawThreadLookup>({
          method: 'POST',
          path: '/graphql',
          token,
          body: {
            query: REVIEW_THREAD_LOOKUP_QUERY,
            variables: { owner, name, number, after },
          },
        });
      const connection = graphqlData(response.data, 'list the review threads')
        .repository?.pullRequest?.reviewThreads;
      if (!connection?.nodes) {
        throw new Error(
          `GitHub did not list the review threads of ${fullName}#${number}`,
        );
      }
      for (const node of connection.nodes) {
        if (
          node?.id &&
          node.comments?.nodes?.some(
            (comment) => comment?.databaseId === commentId,
          )
        ) {
          const root = node.comments.nodes[0]?.databaseId;
          if (typeof root !== 'number') {
            throw new Error(
              `GitHub did not name the first comment of the review thread of ${commentId}`,
            );
          }
          return {
            id: node.id,
            resolved: node.isResolved === true,
            rootCommentId: root,
            lastOtherCommentAt: lastOtherCommentAt(node.comments),
          };
        }
      }
      if (!connection.pageInfo?.hasNextPage) {
        return null;
      }
      after = connection.pageInfo.endCursor ?? null;
    }
    throw new Error(
      `${fullName}#${number} has more than ${MAX_REVIEW_THREAD_PAGES * 100} review threads`,
    );
  }

  /**
   * The latest push to a branch, from GitHub's repository activity (its
   * own record of when it received pushes, which nobody can backdate);
   * `null` when the latest activity of the branch is no push (or none).
   */
  async latestBranchPush(
    fullName: string,
    branch: string,
  ): Promise<BranchPush | null> {
    const token = await this.token();
    const response = await this.http.request<RawActivity[]>({
      path: `/repos/${repoPath(fullName)}/activity`,
      token,
      query: { ref: `refs/heads/${branch}`, direction: 'desc', per_page: 1 },
    });
    const latest = response.data[0];
    const at = Date.parse(latest?.timestamp ?? '');
    if (
      !latest ||
      (latest.activity_type !== 'push' &&
        latest.activity_type !== 'force_push') ||
      typeof latest.after !== 'string' ||
      !Number.isFinite(at)
    ) {
      return null;
    }
    return { after: latest.after, at: new Date(at) };
  }

  /** Resolves a review thread (its GraphQL node ID). */
  async resolveReviewThread(threadId: string): Promise<void> {
    const token = await this.token();
    const response = await this.http.request<RawResolveThread>({
      method: 'POST',
      path: '/graphql',
      token,
      body: {
        query: RESOLVE_REVIEW_THREAD_MUTATION,
        variables: { threadId },
      },
    });
    const thread = graphqlData(response.data, 'resolve the review thread')
      .resolveReviewThread?.thread;
    if (thread?.isResolved !== true) {
      throw new Error('GitHub did not resolve the review thread');
    }
  }

  /**
   * Replies to a review comment of a pull request: the reply goes into
   * the comment's thread. Returns the reply's URL.
   */
  async replyToReviewComment(
    fullName: string,
    number: number,
    commentId: number,
    body: string,
  ): Promise<{ id: number; url: string }> {
    const token = await this.token();
    const response = await this.http.request<{ id: number; html_url: string }>({
      method: 'POST',
      path: `/repos/${repoPath(fullName)}/pulls/${number}/comments/${commentId}/replies`,
      token,
      body: { body: withAppMarker(body) },
    });
    return { id: response.data.id, url: response.data.html_url };
  }

  /**
   * Merges a pull request, exactly at `sha` (GitHub refuses when the head
   * moved), trying the methods in order: a method the repository does not
   * allow, or a rebase GitHub cannot do, goes on to the next one. Returns
   * the method that merged; other refusals throw ({@link GitHubApiError}).
   * Where the base branch requires a merge queue (GitHub refuses the merge
   * as not "through the merge queue"), the pull request is added to the
   * queue instead, at its end (never `jump`: the owner's decision) and
   * expecting exactly `sha` as its head; the queue's settings decide the
   * method then.
   */
  async mergePullRequest(
    fullName: string,
    number: number,
    sha: string,
    methods: readonly MergeMethod[] = MERGE_METHODS,
  ): Promise<MergeResult> {
    const token = await this.token();
    let refusal: unknown = null;
    for (const method of methods) {
      try {
        await this.http.request<{ merged?: boolean }>({
          method: 'PUT',
          path: `/repos/${repoPath(fullName)}/pulls/${number}/merge`,
          token,
          body: { sha, merge_method: method },
        });
        return { kind: 'merged', method };
      } catch (error) {
        if (mergeQueueRequired(error)) {
          return {
            kind: 'queued',
            ...(await this.enqueuePullRequest(token, fullName, number, sha)),
          };
        }
        if (
          error instanceof GitHubApiError &&
          error.githubStatus === 405 &&
          /not allowed|can(?:no|')t be rebased/i.test(error.message)
        ) {
          refusal = error;
          continue;
        }
        throw error;
      }
    }
    throw refusal ?? new Error('No merge method to try');
  }

  /**
   * Adds a pull request to its base branch's merge queue (GraphQL
   * `enqueuePullRequest`), expecting `sha` as its head. A pull request
   * already in the queue stays where it is (`already`).
   */
  private async enqueuePullRequest(
    token: string,
    fullName: string,
    number: number,
    sha: string,
  ): Promise<MergeQueueEntryInfo & { already: boolean }> {
    const [owner, name] = fullName.split('/');
    const lookup = await this.http.request<RawMergeQueueLookup>({
      method: 'POST',
      path: '/graphql',
      token,
      body: {
        query: MERGE_QUEUE_LOOKUP_QUERY,
        variables: { owner, name, number },
      },
    });
    const pull = graphqlData(
      lookup.data,
      'read the pull request for the merge queue',
    ).repository?.pullRequest;
    if (!pull?.id) {
      throw new Error(`GitHub did not find ${fullName}#${number}`);
    }
    if (pull.headRefOid !== sha) {
      // Like a direct merge's 409: the new head commit is tried later.
      throw new GitHubApiError(
        409,
        `The head commit of ${fullName}#${number} moved (now ${String(pull.headRefOid ?? 'unknown').slice(0, 12)}); it was not added to the merge queue`,
      );
    }
    if (pull.isInMergeQueue) {
      return { ...queueEntry(pull.mergeQueueEntry), already: true };
    }
    const response = await this.http.request<RawEnqueue>({
      method: 'POST',
      path: '/graphql',
      token,
      body: {
        query: ENQUEUE_PULL_REQUEST_MUTATION,
        variables: { pullRequestId: pull.id, expectedHeadOid: sha },
      },
    });
    const data = graphqlData(
      response.data,
      'add the pull request to the merge queue',
    );
    return {
      ...queueEntry(data.enqueuePullRequest?.mergeQueueEntry),
      already: false,
    };
  }

  /**
   * Where a pull request stands in its merge queue (GraphQL), and the
   * latest time it was removed from one, with GitHub's reason.
   */
  async mergeQueueState(
    fullName: string,
    number: number,
  ): Promise<MergeQueueState> {
    // The entry and the removal name commits: contents too.
    const token = await this.token();
    const [owner, name] = fullName.split('/');
    const response = await this.http.request<RawMergeQueueState>({
      method: 'POST',
      path: '/graphql',
      token,
      body: {
        query: MERGE_QUEUE_STATE_QUERY,
        variables: { owner, name, number },
      },
    });
    const pull = graphqlData(
      response.data,
      'read the merge queue state of the pull request',
    ).repository?.pullRequest;
    if (!pull || typeof pull.isInMergeQueue !== 'boolean') {
      throw new Error(
        `GitHub did not say whether ${fullName}#${number} is in a merge queue`,
      );
    }
    const removed = pull.timelineItems?.nodes?.at(-1) ?? null;
    const removedAt = removed?.createdAt ? new Date(removed.createdAt) : null;
    return {
      entry: pull.isInMergeQueue ? queueEntry(pull.mergeQueueEntry) : null,
      lastRemoval:
        removed && removedAt && Number.isFinite(removedAt.getTime())
          ? {
              at: removedAt,
              reason:
                typeof removed.reason === 'string' && removed.reason
                  ? removed.reason
                  : null,
              headSha: shaOrNull(removed.beforeCommit?.oid),
            }
          : null,
    };
  }

  /**
   * Creates a repository as the owner, empty or (`autoInit`) with a README
   * as its first commit: `POST /user/repos` in their
   * own account, `POST /orgs/{org}/repos` in one of their organizations.
   */
  async createRepository(input: {
    owner: string;
    name: string;
    private: boolean;
    description: string | null;
    autoInit?: boolean;
  }): Promise<CreatedRepository> {
    const token = await this.token();
    const { login } = await this.accounts();
    const own = input.owner.toLowerCase() === login.toLowerCase();
    const response = await this.http.request<RawRepository>({
      method: 'POST',
      path: own
        ? '/user/repos'
        : `/orgs/${encodeURIComponent(input.owner)}/repos`,
      token,
      body: {
        name: input.name,
        private: input.private,
        ...(input.description ? { description: input.description } : {}),
        auto_init: input.autoInit ?? false,
      },
    });
    this.listingCache = null;
    return {
      id: response.data.id,
      owner: response.data.owner.login,
      name: response.data.name,
      defaultBranch: response.data.default_branch ?? null,
      htmlUrl: response.data.html_url,
    };
  }

  // -------------------------------------------------------------------------

  /** Logs as whom the app works on GitHub. Never fails the start. */
  onApplicationBootstrap(): void {
    if (!this.configured) {
      return;
    }
    void this.accounts(true)
      .then(({ login, scopes }) => {
        this.logger.log(`Working on GitHub as ${login}`);
        const missing = missingScopes(scopes);
        if (missing.length > 0) {
          this.logger.warn(
            `The GitHub token lacks the scopes ${missing.join(', ')}; log in again on the Settings page or run \`gh auth refresh -s ${missing.join(',')}\``,
          );
        }
      })
      .catch((error: unknown) =>
        this.logger.warn(`GitHub is not usable: ${errorText(error)}`),
      );
  }

  private async fetchAccounts(): Promise<GitHubAccounts> {
    const token = await this.token();
    const user = await this.http.request<{ login: string }>({
      path: '/user',
      token,
    });
    const header = user.headers.get('x-oauth-scopes');
    const orgs = await this.http.paginate<
      { login: string }[],
      { login: string }
    >({ path: '/user/orgs', token }, (page) => page);
    return {
      login: user.data.login,
      scopes:
        header === null
          ? null
          : header
              .split(',')
              .map((scope) => scope.trim())
              .filter(Boolean),
      accounts: [
        { login: user.data.login, type: 'User' },
        ...orgs
          .map(
            (org): GitHubAccountDto => ({
              login: org.login,
              type: 'Organization',
            }),
          )
          .sort((a, b) =>
            a.login.localeCompare(b.login, 'en', { sensitivity: 'base' }),
          ),
      ],
    };
  }

  private async fetchListing(): Promise<RepositoryListing> {
    const token = await this.token();
    const raw = await this.http.paginate<RawRepository[], RawRepository>(
      {
        path: '/user/repos',
        token,
        query: {
          affiliation: 'owner,collaborator,organization_member',
          per_page: 100,
        },
      },
      (page) => page,
    );
    const seen = new Set<number>();
    const repositories = raw
      .map(toRepository)
      .filter((repository) => {
        if (seen.has(repository.id)) {
          return false;
        }
        seen.add(repository.id);
        return true;
      })
      .sort((a, b) =>
        a.fullName.localeCompare(b.fullName, 'en', { sensitivity: 'base' }),
      );
    return { repositories, fetchedAt: new Date(this.now()) };
  }
}

/**
 * Scopes of {@link REQUIRED_SCOPES} the token lacks (`repo` covers private
 * repositories, `workflow` pushing workflow files, `read:org` listing
 * organizations). Fine-grained tokens report no scopes: nothing missing.
 */
export function missingScopes(scopes: string[] | null): string[] {
  if (scopes === null) {
    return [];
  }
  const has = new Set(scopes);
  return REQUIRED_SCOPES.filter(
    (scope) =>
      !has.has(scope) &&
      // `admin:org` and `write:org` include `read:org`.
      !(scope === 'read:org' && (has.has('admin:org') || has.has('write:org'))),
  );
}

/**
 * Whether GitHub reports merge conflicts: `mergeable` is `null` while it
 * computes it, and `false` when the test merge with the base branch failed
 * (`mergeable_state` is then `dirty`, or `draft` for a draft); checks and
 * branch rules show as `blocked` or `unstable` with `mergeable: true`.
 */
export function mergeConflict(raw: {
  state: string;
  mergeable?: boolean | null;
  mergeable_state?: string;
}): boolean | null {
  if (
    raw.state !== 'open' ||
    raw.mergeable === undefined ||
    raw.mergeable === null ||
    raw.mergeable_state === 'unknown'
  ) {
    return null;
  }
  return raw.mergeable === false;
}
