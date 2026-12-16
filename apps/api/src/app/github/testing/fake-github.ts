import { withAppMarker } from '../app-marker';
import { GitHubHttp, type FetchLike } from '../github-http';
import { GitHubService } from '../github.service';
import { GitHubToken } from '../github-token';

/** The owner's token the fake GitHub accepts (and `gh auth token` gives). */
export const FAKE_TOKEN = 'gho_fakeownertoken';

/** The owner's login by default. */
export const FAKE_LOGIN = 'alice';

export interface FakeRepository {
  id: number;
  owner: string;
  name: string;
  private: boolean;
  defaultBranch: string;
  archived?: boolean;
  description?: string | null;
}

export interface FakePullRequest {
  number: number;
  repositoryId: number;
  title: string;
  body: string;
  head: string;
  base: string;
  draft: boolean;
  state: 'open' | 'closed';
  merged: boolean;
  createdAt: string;
  /** Head commit (40 hex digits). */
  headSha: string;
  /**
   * `mergeable` and `mergeable_state` of the single pull request (default:
   * mergeable, `clean`).
   */
  mergeable?: boolean | null;
  mergeableState?: string;
  /** The base branch requires a merge queue: direct merges are refused. */
  requiresMergeQueue?: boolean;
  /** Its merge queue entry while it is in the queue. */
  queueEntry?: {
    position: number;
    state: string;
    groupSha: string;
    enqueuedAt?: string;
  } | null;
  /** The commit a merge put on the base branch (returned once merged). */
  mergeCommitSha?: string;
  /** When it was merged (default: a fixed date in the past). */
  mergedAt?: string;
  /** Removals from the merge queue (timeline), oldest first. */
  queueRemovals?: { at: string; reason: string; headSha: string }[];
}

/** An issue or pull request for references (`#12`). */
export interface FakeIssue {
  repositoryId: number;
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  author: string | null;
  labels: string[];
  updatedAt: string;
  comments: { author: string | null; body: string; createdAt: string }[];
  /** Set for pull requests. */
  pull: {
    merged: boolean;
    draft: boolean;
    head: string;
    base: string;
    /** `null`: GitHub refuses the diff as too large (406). */
    diff: string | null;
    files: {
      filename: string;
      status: string;
      additions: number;
      deletions: number;
      patch?: string;
    }[];
    reviewComments: {
      author: string | null;
      body: string;
      createdAt: string;
      path: string;
      line: number;
    }[];
    reviews: {
      author: string | null;
      body: string;
      state: string;
      submittedAt: string;
    }[];
  } | null;
}

/** A check run of a commit (PR automation). */
export interface FakeCheckRun {
  id: number;
  name: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: string | null;
  app: string;
  title?: string;
  summary?: string;
}

/** A review or review comment of a pull request created through the app. */
export interface FakeReviewItem {
  kind: 'review' | 'review_comment' | 'comment';
  id: number;
  author: string;
  authorType?: 'User' | 'Bot';
  body: string;
  createdAt: string;
  state?: string;
  /** Reviews: the commit reviewed. */
  commitId?: string;
  path?: string;
  line?: number;
  diffHunk?: string;
}

/** A review thread of a pull request (GraphQL `reviewThreads`). */
export interface FakeReviewThread {
  /** GraphQL node ID; default `T_<repository id>_<number>_<index>`. */
  id?: string;
  /**
   * REST IDs (`databaseId`) of the thread's comments, the first one's
   * first; replies through the fake are added.
   */
  commentIds?: number[];
  /**
   * Times of the later comments (`commentIds` from the second on, same
   * order); default `createdAt`. Replies through the fake add theirs.
   */
  replyDates?: string[];
  /**
   * Bodies of the later comments (same order as `replyDates`); default
   * `A reply`, for comments in `appCommentIds` with the app's marker.
   * Replies through the fake add theirs.
   */
  replyBodies?: string[];
  /**
   * Comments written with the owner's token (GraphQL `viewerDidAuthor`):
   * by the app itself or by the owner.
   */
  appCommentIds?: number[];
  /**
   * When the first comment was published (its review submitted; default
   * `createdAt`; `null`: GitHub gives none) and last edited.
   */
  publishedAt?: string | null;
  lastEditedAt?: string;
  /** `comments.totalCount` GitHub reports; default: all comments. */
  totalCount?: number;
  resolved: boolean;
  outdated?: boolean;
  author: string;
  authorType?: 'User' | 'Bot';
  body: string;
  path?: string;
  line?: number;
  createdAt?: string;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  /** `Accept` header. */
  accept: string | null;
  /** `owner`: with the owner's token; `none`: without or with another. */
  auth: 'owner' | 'none';
  body: unknown;
}

const json = (status: number, body: unknown, headers: HeadersInit = {}) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/**
 * A GitHub API in memory, for tests without network. Every request must
 * carry the owner's token ({@link acceptedToken}, else 401); the owner can
 * access every repository of {@link repositories}.
 */
export class FakeGitHub {
  /** The owner's login (`GET /user`). */
  login = FAKE_LOGIN;
  /** `X-OAuth-Scopes` of `GET /user`; `null`: no header (fine-grained). */
  scopes: string | null = 'repo, workflow, read:org, gist';
  /** Organizations the owner is a member of (`GET /user/orgs`). */
  readonly organizations: string[] = [];
  /** The token GitHub accepts (change it to make GitHub refuse). */
  acceptedToken = FAKE_TOKEN;
  /** The token the token reader (`gh auth token`) gives. */
  ownerToken = FAKE_TOKEN;
  /** Set: reading the token fails with it (e.g. `gh` not logged in). */
  tokenError: Error | null = null;
  /** How often the token was read. */
  tokenReads = 0;
  readonly repositories: FakeRepository[] = [];
  readonly pulls: FakePullRequest[] = [];
  readonly issues: FakeIssue[] = [];
  readonly requests: RecordedRequest[] = [];
  /** Page size of `/user/repos` and `/user/orgs` (to test pagination). */
  pageSize = 100;
  /** Whether a head branch exists on GitHub (for pull requests). */
  headExists: (repository: FakeRepository, head: string) => boolean = () =>
    true;
  /** Check runs and commit statuses per commit SHA. */
  readonly checkRuns = new Map<string, FakeCheckRun[]>();
  readonly statuses = new Map<
    string,
    { context: string; state: string; description?: string }[]
  >();
  /** Reviews and review comments per `<repository id>#<number>`. */
  readonly reviewItems = new Map<string, FakeReviewItem[]>();
  /**
   * Permission per login (`admin`, `write`, `read`, ...); others 404. The
   * owner is `admin` unless set otherwise.
   */
  readonly collaborators = new Map<string, string>();
  /** Logs of GitHub Actions jobs by job ID. */
  readonly jobLogs = new Map<number, string>();
  /** Review threads per `<repository id>#<number>`. */
  readonly reviewThreads = new Map<string, FakeReviewThread[]>();
  /** Replies to review comments posted through the API. */
  readonly reviewReplies: {
    repositoryId: number;
    number: number;
    commentId: number;
    id: number;
    body: string;
  }[] = [];
  /** GraphQL IDs of the review threads resolved through the API. */
  readonly resolvedThreads: string[] = [];
  /**
   * Repository activity (`GET /repos/{owner}/{repo}/activity`) per
   * repository ID, in any order.
   */
  readonly activity = new Map<
    number,
    { activity_type: string; ref: string; after: string; timestamp: string }[]
  >();
  /** Merge methods the repositories allow. */
  allowedMergeMethods = new Set(['rebase', 'squash', 'merge']);
  /** Merges done: pull request number and method. */
  readonly merges: { number: number; method: string; sha: string }[] = [];
  /** Pull requests added to a merge queue: number and expected head. */
  readonly enqueued: { number: number; sha: string }[] = [];
  /** Head commit GitHub reports for a new pull request's branch. */
  headSha: (repository: FakeRepository, head: string) => string = () =>
    'a'.repeat(40);
  /** Answers a request before the fake does, e.g. with an error. */
  intercept: ((request: RecordedRequest) => Response | undefined) | null = null;
  private nextId = 1000;

  readonly fetch: FetchLike = async (url, init) => this.handle(url, init);
  readonly http = new GitHubHttp(this.fetch, { sleep: async () => undefined });
  /** The owner's token, read as `gh auth token` would give it. */
  readonly tokens = new GitHubToken(async () => {
    this.tokenReads++;
    if (this.tokenError) {
      throw this.tokenError;
    }
    return this.ownerToken;
  });
  readonly service = new GitHubService(this.tokens, this.http);

  /** An organization the owner is a member of. */
  addOrganization(login: string): string {
    this.organizations.push(login);
    return login;
  }

  /** A repository the owner can access, in `owner`'s account. */
  addRepository(
    owner: string,
    name: string,
    options: Partial<FakeRepository> = {},
  ): FakeRepository {
    const repository: FakeRepository = {
      id: this.nextId++,
      owner,
      name,
      private: true,
      defaultBranch: 'main',
      ...options,
    };
    this.repositories.push(repository);
    return repository;
  }

  /** Adds an issue (or, with `pull`, a pull request) to a repository. */
  addIssue(
    repository: FakeRepository,
    options: Partial<Omit<FakeIssue, 'pull'>> & {
      pull?: Partial<NonNullable<FakeIssue['pull']>> | boolean;
    } = {},
  ): FakeIssue {
    const { pull, ...rest } = options;
    const issue: FakeIssue = {
      repositoryId: repository.id,
      number:
        this.issues.filter((entry) => entry.repositoryId === repository.id)
          .length + 1,
      title: 'An issue',
      body: '',
      state: 'open',
      author: 'octocat',
      labels: [],
      updatedAt: new Date(
        Date.UTC(2026, 0, 1 + this.issues.length),
      ).toISOString(),
      comments: [],
      ...rest,
      pull: pull
        ? {
            merged: false,
            draft: false,
            head: 'feature',
            base: 'main',
            diff: 'diff --git a/a.txt b/a.txt\n+added\n',
            files: [],
            reviewComments: [],
            reviews: [],
            ...(typeof pull === 'object' ? pull : {}),
          }
        : null,
    };
    this.issues.push(issue);
    return issue;
  }

  /** Requests to a path (without query). */
  requestsTo(method: string, pattern: RegExp): RecordedRequest[] {
    return this.requests.filter(
      (request) => request.method === method && pattern.test(request.path),
    );
  }

  private async handle(url: string, init: RequestInit): Promise<Response> {
    const parsed = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const authorization = new Headers(init.headers).get('authorization') ?? '';
    const credential = authorization.replace(/^Bearer /, '');
    const request: RecordedRequest = {
      method,
      path: parsed.pathname,
      query: parsed.searchParams,
      accept: new Headers(init.headers).get('accept'),
      auth: credential === this.acceptedToken ? 'owner' : 'none',
      body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
    };
    this.requests.push(request);
    const intercepted = this.intercept?.(request);
    if (intercepted) {
      return intercepted;
    }
    if (request.auth !== 'owner') {
      return json(401, { message: 'Bad credentials' });
    }
    return this.route(request);
  }

  private repositoryByName(owner: string, name: string) {
    const repository = this.repositories.find(
      (entry) =>
        entry.owner.toLowerCase() === owner.toLowerCase() &&
        entry.name.toLowerCase() === name.toLowerCase(),
    );
    return repository ? { repository } : null;
  }

  private rawRepository(repository: FakeRepository) {
    return {
      id: repository.id,
      name: repository.name,
      full_name: `${repository.owner}/${repository.name}`,
      owner: { login: repository.owner },
      private: repository.private,
      archived: repository.archived ?? false,
      default_branch: repository.defaultBranch,
      description: repository.description ?? null,
      pushed_at: '2026-01-01T00:00:00Z',
      html_url: `https://github.com/${repository.owner}/${repository.name}`,
    };
  }

  private rawPull(pull: FakePullRequest) {
    const repository = this.repositoryById(pull.repositoryId);
    return {
      number: pull.number,
      html_url: `https://github.com/${repository.owner}/${repository.name}/pull/${pull.number}`,
      title: pull.title,
      state: pull.state,
      draft: pull.draft,
      merged_at: pull.merged ? (pull.mergedAt ?? '2026-01-02T00:00:00Z') : null,
      merge_commit_sha: pull.merged ? (pull.mergeCommitSha ?? null) : null,
      closed_at: pull.state === 'closed' ? '2026-01-02T00:00:00Z' : null,
      created_at: pull.createdAt,
      head: { ref: pull.head, sha: pull.headSha },
      base: { ref: pull.base },
    };
  }

  private rawIssue(issue: FakeIssue) {
    const repository = this.repositoryById(issue.repositoryId);
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body,
      state: issue.state,
      draft: issue.pull?.draft ?? false,
      user: issue.author ? { login: issue.author } : null,
      labels: issue.labels.map((name) => ({ name })),
      comments: issue.comments.length,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: issue.updatedAt,
      closed_at: issue.state === 'closed' ? issue.updatedAt : null,
      html_url: `https://github.com/${repository.owner}/${repository.name}/${issue.pull ? 'pull' : 'issues'}/${issue.number}`,
      ...(issue.pull
        ? {
            pull_request: {
              merged_at: issue.pull.merged ? issue.updatedAt : null,
            },
          }
        : {}),
    };
  }

  private repositoryById(id: number): FakeRepository {
    return this.repositories.find((entry) => entry.id === id) as FakeRepository;
  }

  /** A page of a list, with a `Link` header to the next one. */
  private page<T>(
    request: RecordedRequest,
    all: T[],
    maxPerPage = Infinity,
  ): Response {
    const perPage = Math.min(
      Number(request.query.get('per_page') ?? 30),
      maxPerPage,
    );
    const page = Number(request.query.get('page') ?? 1);
    const headers: Record<string, string> = {};
    if (page * perPage < all.length) {
      headers['link'] =
        `<https://api.github.com${request.path}?per_page=${perPage}&page=${page + 1}>; rel="next"`;
    }
    return json(200, all.slice((page - 1) * perPage, page * perPage), headers);
  }

  /** Issue routes: issues, comments, pull request details, diffs, search. */
  private issueRoute(request: RecordedRequest): Response | undefined {
    const { method, path } = request;
    if (method !== 'GET') {
      return undefined;
    }
    if (path === '/search/issues') {
      const q = request.query.get('q') ?? '';
      const repo = /repo:(\S+)/.exec(q)?.[1] ?? '';
      const [owner, name] = repo.split('/');
      const found = this.repositoryByName(owner ?? '', name ?? '');
      if (!found) {
        return json(422, { message: 'Validation Failed' });
      }
      const words = q
        .replace(/repo:\S+/, '')
        .replace('in:title', '')
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      const items = this.issues.filter(
        (issue) =>
          issue.repositoryId === found.repository.id &&
          words.every((word) => issue.title.toLowerCase().includes(word)),
      );
      return json(200, {
        total_count: items.length,
        items: items.map((issue) => this.rawIssue(issue)),
      });
    }
    const match =
      /^\/repos\/([^/]+)\/([^/]+)\/(issues|pulls)(?:\/(\d+)(?:\/(comments|reviews|files))?)?$/.exec(
        path,
      );
    if (!match) {
      return undefined;
    }
    const found = this.repositoryByName(
      decodeURIComponent(match[1]),
      decodeURIComponent(match[2]),
    );
    if (!found) {
      return json(404, { message: 'Not Found' });
    }
    const { repository } = found;
    const [, , , collection, number, sub] = match;
    const issue = number
      ? this.issues.find(
          (entry) =>
            entry.repositoryId === repository.id &&
            entry.number === Number(number),
        )
      : undefined;
    if (collection === 'pulls' && (!number || !issue)) {
      // Pull requests created through the app (see `pulls`).
      return undefined;
    }
    if (collection === 'issues' && !number) {
      return this.page(
        request,
        this.issues
          .filter((entry) => entry.repositoryId === repository.id)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .map((entry) => this.rawIssue(entry)),
      );
    }
    if (!issue || (collection === 'pulls' && !issue.pull)) {
      return json(404, { message: 'Not Found' });
    }
    if (collection === 'issues') {
      return sub === 'comments'
        ? this.page(
            request,
            issue.comments.map((comment) => ({
              user: comment.author ? { login: comment.author } : null,
              body: comment.body,
              created_at: comment.createdAt,
            })),
          )
        : sub
          ? json(404, { message: 'Not Found' })
          : json(200, this.rawIssue(issue));
    }
    const pull = issue.pull as NonNullable<FakeIssue['pull']>;
    switch (sub) {
      case 'comments':
        return this.page(
          request,
          pull.reviewComments.map((comment) => ({
            user: comment.author ? { login: comment.author } : null,
            body: comment.body,
            created_at: comment.createdAt,
            path: comment.path,
            line: comment.line,
          })),
        );
      case 'reviews':
        return this.page(
          request,
          pull.reviews.map((review) => ({
            user: review.author ? { login: review.author } : null,
            body: review.body,
            state: review.state,
            submitted_at: review.submittedAt,
          })),
        );
      case 'files':
        return this.page(request, pull.files);
    }
    if (request.accept === 'application/vnd.github.diff') {
      return pull.diff === null
        ? json(406, {
            message:
              'Sorry, the diff exceeded the maximum number of lines (20000)',
          })
        : new Response(pull.diff, {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
    }
    return json(200, {
      number: issue.number,
      draft: pull.draft,
      merged_at: pull.merged ? issue.updatedAt : null,
      head: { ref: pull.head },
      base: { ref: pull.base },
      additions: 10,
      deletions: 2,
      changed_files: pull.files.length || 1,
      review_comments: pull.reviewComments.length,
    });
  }

  /** Routes the PR automation reads: checks, statuses, reviews, logs. */
  private automationRoute(request: RecordedRequest): Response | undefined {
    const { method, path } = request;
    const match =
      /^\/repos\/([^/]+)\/([^/]+)\/(commits\/([0-9a-f]{40})\/(check-runs|status)|(pulls|issues)\/(\d+)\/(reviews|comments)|collaborators\/([^/]+)\/permission|actions\/jobs\/(\d+)\/logs)$/.exec(
        path,
      );
    if (method !== 'GET' || !match) {
      return undefined;
    }
    const found = this.repositoryByName(
      decodeURIComponent(match[1]),
      decodeURIComponent(match[2]),
    );
    if (!found) {
      return json(404, { message: 'Not Found' });
    }
    const { repository } = found;
    const [, , , , sha, commitPart, collection, number, pullPart, login, job] =
      match;
    if (sha) {
      if (commitPart === 'check-runs') {
        const runs = this.checkRuns.get(sha) ?? [];
        return json(200, {
          total_count: runs.length,
          check_runs: runs.map((run) => ({
            id: run.id,
            name: run.name,
            status: run.status,
            conclusion: run.conclusion,
            html_url: `https://github.com/${repository.owner}/${repository.name}/runs/${run.id}`,
            app: { slug: run.app },
            output: { title: run.title ?? null, summary: run.summary ?? null },
          })),
        });
      }
      return json(200, {
        state: 'failure',
        statuses: (this.statuses.get(sha) ?? []).map((status) => ({
          ...status,
          target_url: 'https://ci.example.com/build',
        })),
      });
    }
    if (number) {
      if (
        !this.pulls.some(
          (pull) =>
            pull.repositoryId === repository.id &&
            pull.number === Number(number),
        )
      ) {
        return undefined;
      }
      const user = (item: FakeReviewItem) => ({
        login: item.author,
        type: item.authorType ?? 'User',
      });
      if (collection === 'issues') {
        if (pullPart !== 'comments') {
          return json(404, { message: 'Not Found' });
        }
        const since = request.query.get('since') ?? '';
        return this.page(
          request,
          (this.reviewItems.get(`${repository.id}#${number}`) ?? [])
            .filter(
              (item) => item.kind === 'comment' && item.createdAt >= since,
            )
            .map((item) => ({
              id: item.id,
              user: user(item),
              body: item.body,
              created_at: item.createdAt,
            })),
        );
      }
      const items = (
        this.reviewItems.get(`${repository.id}#${number}`) ?? []
      ).filter((item) =>
        pullPart === 'reviews'
          ? item.kind === 'review'
          : item.kind === 'review_comment',
      );
      return pullPart === 'reviews'
        ? this.page(
            request,
            items.map((item) => ({
              id: item.id,
              user: user(item),
              body: item.body,
              state: item.state ?? 'COMMENTED',
              submitted_at: item.createdAt,
              commit_id: item.commitId ?? null,
            })),
          )
        : json(
            200,
            items
              .slice()
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
              .map((item) => ({
                id: item.id,
                user: user(item),
                body: item.body,
                created_at: item.createdAt,
                path: item.path,
                line: item.line ?? null,
                diff_hunk: item.diffHunk ?? null,
              })),
          );
    }
    if (login) {
      const name = decodeURIComponent(login);
      const permission =
        this.collaborators.get(name) ??
        (name.toLowerCase() === this.login.toLowerCase() ? 'admin' : undefined);
      return permission
        ? json(200, {
            permission: permission === 'maintain' ? 'write' : permission,
            role_name: permission,
          })
        : json(404, { message: 'Not Found' });
    }
    const log = this.jobLogs.get(Number(job));
    return log === undefined
      ? json(404, { message: 'Not Found' })
      : new Response(log, {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
  }

  /** GraphQL ID of a review thread (`<repository id>#<number>`, index). */
  private threadId(key: string, index: number, thread: FakeReviewThread) {
    return thread.id ?? `T_${key.replace('#', '_')}_${index}`;
  }

  /**
   * `POST /repos/{owner}/{repo}/pulls/{number}/comments/{id}/replies`: the
   * comment must be a review comment of the pull request (in
   * {@link reviewItems} or a thread's `commentIds`).
   */
  private replyRoute(request: RecordedRequest): Response | undefined {
    const { method, path } = request;
    const match =
      /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(
        path,
      );
    if (method !== 'POST' || !match) {
      return undefined;
    }
    const found = this.repositoryByName(
      decodeURIComponent(match[1]),
      decodeURIComponent(match[2]),
    );
    const number = Number(match[3]);
    const commentId = Number(match[4]);
    if (
      !found ||
      !this.pulls.some(
        (pull) =>
          pull.repositoryId === found.repository.id && pull.number === number,
      )
    ) {
      return json(404, { message: 'Not Found' });
    }
    const { repository } = found;
    const key = `${repository.id}#${number}`;
    const thread = (this.reviewThreads.get(key) ?? []).find((entry) =>
      entry.commentIds?.includes(commentId),
    );
    const known =
      !!thread ||
      (this.reviewItems.get(key) ?? []).some(
        (item) => item.kind === 'review_comment' && item.id === commentId,
      );
    if (!known) {
      return json(404, { message: 'Not Found' });
    }
    if (thread && thread.commentIds?.[0] !== commentId) {
      // GitHub takes replies only to a thread's first comment.
      return json(422, {
        message: 'Validation Failed',
        errors: [{ message: 'Replies to replies are not supported.' }],
      });
    }
    const body = (request.body ?? {}) as { body?: unknown };
    if (typeof body.body !== 'string' || body.body === '') {
      return json(422, {
        message: 'Validation Failed',
        errors: [{ message: 'body is missing' }],
      });
    }
    const id = this.nextId++;
    this.reviewReplies.push({
      repositoryId: repository.id,
      number,
      commentId,
      id,
      body: body.body,
    });
    if (thread?.commentIds) {
      thread.replyDates ??= [];
      thread.replyDates[thread.commentIds.length - 1] =
        new Date().toISOString();
      thread.replyBodies ??= [];
      thread.replyBodies[thread.commentIds.length - 1] = body.body;
      thread.commentIds.push(id);
      (thread.appCommentIds ??= []).push(id);
    }
    return json(201, {
      id,
      body: body.body,
      in_reply_to_id: commentId,
      html_url: `https://github.com/${repository.owner}/${repository.name}/pull/${number}#discussion_r${id}`,
    });
  }

  /** `GET /repos/{owner}/{repo}/activity` (newest first). */
  private activityRoute(request: RecordedRequest): Response | undefined {
    const { method, path } = request;
    const match = /^\/repos\/([^/]+)\/([^/]+)\/activity$/.exec(path);
    if (method !== 'GET' || !match) {
      return undefined;
    }
    const found = this.repositoryByName(
      decodeURIComponent(match[1]),
      decodeURIComponent(match[2]),
    );
    if (!found) {
      return json(404, { message: 'Not Found' });
    }
    const ref = request.query.get('ref');
    const perPage = Number(request.query.get('per_page') ?? 30);
    return json(
      200,
      (this.activity.get(found.repository.id) ?? [])
        .filter((entry) => !ref || entry.ref === ref)
        .slice()
        .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
        .slice(0, perPage),
    );
  }

  /** GraphQL mutation `resolveReviewThread`. */
  private resolveThread(threadId: string): Response {
    for (const [key, threads] of this.reviewThreads) {
      const index = threads.findIndex(
        (thread, position) => this.threadId(key, position, thread) === threadId,
      );
      if (index < 0) {
        continue;
      }
      threads[index].resolved = true;
      this.resolvedThreads.push(threadId);
      return json(200, {
        data: {
          resolveReviewThread: { thread: { id: threadId, isResolved: true } },
        },
      });
    }
    return json(200, {
      data: { resolveReviewThread: null },
      errors: [
        {
          message: `Could not resolve to a node with the global id of '${threadId}'`,
        },
      ],
    });
  }

  /** GraphQL: the review threads of a pull request, and resolving one. */
  private graphqlRoute(request: RecordedRequest): Response | undefined {
    const { method, path } = request;
    if (method !== 'POST' || path !== '/graphql') {
      return undefined;
    }
    const body = request.body as {
      query?: string;
      variables?: {
        owner?: string;
        name?: string;
        number?: number;
        after?: string | null;
        threadId?: string;
      };
    };
    const variables = body.variables ?? {};
    if (body.query?.includes('resolveReviewThread')) {
      return this.resolveThread(variables.threadId ?? '');
    }
    if (body.query?.includes('enqueuePullRequest')) {
      return this.enqueue(
        body.variables as { pullRequestId?: string; expectedHeadOid?: string },
      );
    }
    if (body.query?.includes('isInMergeQueue')) {
      return this.mergeQueueQuery(variables);
    }
    const found = this.repositoryByName(
      variables.owner ?? '',
      variables.name ?? '',
    );
    if (!body.query?.includes('reviewThreads') || !found) {
      return json(200, { errors: [{ message: 'Fake GitHub: unknown query' }] });
    }
    const key = `${found.repository.id}#${variables.number}`;
    const all = this.reviewThreads.get(key) ?? [];
    // Pages of two, to exercise the cursor.
    const start = Number(variables.after ?? 0);
    const page = all.slice(start, start + 2);
    const later = (thread: FakeReviewThread) =>
      (thread.commentIds ?? []).slice(1).map((databaseId, index) => ({
        databaseId,
        body:
          thread.replyBodies?.[index] ??
          (thread.appCommentIds?.includes(databaseId)
            ? withAppMarker('A reply')
            : 'A reply'),
        createdAt:
          thread.replyDates?.[index] ??
          thread.createdAt ??
          '2026-01-01T00:00:00Z',
        publishedAt:
          thread.replyDates?.[index] ??
          thread.createdAt ??
          '2026-01-01T00:00:00Z',
        lastEditedAt: null,
        viewerDidAuthor: thread.appCommentIds?.includes(databaseId) ?? false,
        author: { __typename: 'User', login: 'someone' },
      }));
    return json(200, {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: {
                hasNextPage: start + 2 < all.length,
                endCursor: String(start + 2),
              },
              nodes: page.map((thread, index) => ({
                id: this.threadId(key, start + index, thread),
                isResolved: thread.resolved,
                isOutdated: thread.outdated ?? false,
                path: thread.path ?? 'src/app.ts',
                line: thread.line ?? 1,
                originalLine: thread.line ?? 1,
                comments: {
                  totalCount: thread.totalCount ?? 1 + later(thread).length,
                  nodes: [
                    {
                      databaseId: thread.commentIds?.[0] ?? null,
                      viewerDidAuthor:
                        thread.appCommentIds?.includes(
                          thread.commentIds?.[0] ?? -1,
                        ) ?? false,
                      publishedAt:
                        thread.publishedAt === undefined
                          ? (thread.createdAt ?? '2026-01-01T00:00:00Z')
                          : thread.publishedAt,
                      lastEditedAt: thread.lastEditedAt ?? null,
                      body: thread.body,
                      createdAt: thread.createdAt ?? '2026-01-01T00:00:00Z',
                      author: {
                        __typename: thread.authorType ?? 'User',
                        // GraphQL names apps without `[bot]`.
                        login: thread.author.replace(/\[bot\]$/, ''),
                      },
                    },
                    ...later(thread),
                  ],
                },
              })),
            },
          },
        },
      },
    });
  }

  private fakeQueueEntry(pull: FakePullRequest) {
    const entry = pull.queueEntry;
    return entry
      ? {
          position: entry.position,
          state: entry.state,
          enqueuedAt: entry.enqueuedAt ?? null,
          headCommit: { oid: entry.groupSha },
        }
      : null;
  }

  /** GraphQL: a pull request's merge queue entry and removals. */
  private mergeQueueQuery(variables: {
    owner?: string;
    name?: string;
    number?: number;
  }): Response {
    const found = this.repositoryByName(
      variables.owner ?? '',
      variables.name ?? '',
    );
    const pull = this.pulls.find(
      (entry) =>
        entry.repositoryId === found?.repository.id &&
        entry.number === variables.number,
    );
    if (!found || !pull) {
      return json(200, { data: { repository: { pullRequest: null } } });
    }
    const removals = pull.queueRemovals ?? [];
    return json(200, {
      data: {
        repository: {
          pullRequest: {
            id: `PR_${found.repository.id}_${pull.number}`,
            headRefOid: pull.headSha,
            isInMergeQueue: !!pull.queueEntry,
            mergeQueueEntry: this.fakeQueueEntry(pull),
            timelineItems: {
              nodes: removals.slice(-1).map((removal) => ({
                createdAt: removal.at,
                reason: removal.reason,
                beforeCommit: { oid: removal.headSha },
              })),
            },
          },
        },
      },
    });
  }

  /** GraphQL `enqueuePullRequest`. */
  private enqueue(variables: {
    pullRequestId?: string;
    expectedHeadOid?: string;
  }): Response {
    const match = /^PR_(\d+)_(\d+)$/.exec(variables.pullRequestId ?? '');
    const pull = match
      ? this.pulls.find(
          (entry) =>
            entry.repositoryId === Number(match[1]) &&
            entry.number === Number(match[2]),
        )
      : undefined;
    const repository = this.repositories.find(
      (entry) => entry.id === pull?.repositoryId,
    );
    if (!pull || !repository) {
      return json(200, {
        errors: [{ message: 'Could not resolve to a PullRequest' }],
      });
    }
    if (variables.expectedHeadOid !== pull.headSha) {
      return json(200, {
        errors: [{ message: 'The expected head OID does not match' }],
      });
    }
    const position = this.pulls.filter((entry) => entry.queueEntry).length + 1;
    pull.queueEntry = {
      position,
      state: 'QUEUED',
      groupSha: 'c'.repeat(40),
      enqueuedAt: new Date().toISOString(),
    };
    this.enqueued.push({ number: pull.number, sha: pull.headSha });
    return json(200, {
      data: {
        enqueuePullRequest: { mergeQueueEntry: this.fakeQueueEntry(pull) },
      },
    });
  }

  /** The merge queue merges a pull request that is in it. */
  mergeFromQueue(number: number): void {
    const pull = this.pulls.find((entry) => entry.number === number);
    if (!pull?.queueEntry) {
      throw new Error(`#${number} is not in the merge queue`);
    }
    pull.queueEntry = null;
    pull.state = 'closed';
    pull.merged = true;
    this.merges.push({ number, method: 'queue', sha: pull.headSha });
  }

  /** The merge queue removes a pull request without merging it. */
  removeFromQueue(number: number, reason: string, at = new Date()): void {
    const pull = this.pulls.find((entry) => entry.number === number);
    if (!pull?.queueEntry) {
      throw new Error(`#${number} is not in the merge queue`);
    }
    pull.queueEntry = null;
    pull.queueRemovals = [
      ...(pull.queueRemovals ?? []),
      { at: at.toISOString(), reason, headSha: pull.headSha },
    ];
  }

  /** `PUT /repos/{owner}/{repo}/pulls/{number}/merge`. */
  private mergeRoute(request: RecordedRequest): Response | undefined {
    const { method, path } = request;
    const match = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge$/.exec(path);
    if (method !== 'PUT' || !match) {
      return undefined;
    }
    const found = this.repositoryByName(
      decodeURIComponent(match[1]),
      decodeURIComponent(match[2]),
    );
    const pull = this.pulls.find(
      (entry) =>
        entry.repositoryId === found?.repository.id &&
        entry.number === Number(match[3]),
    );
    if (!found || !pull) {
      return json(404, { message: 'Not Found' });
    }
    const body = (request.body ?? {}) as {
      sha?: string;
      merge_method?: string;
    };
    const merging = body.merge_method ?? 'merge';
    if (!this.allowedMergeMethods.has(merging)) {
      return json(405, {
        message: `${merging[0].toUpperCase()}${merging.slice(1)} merges are not allowed on this repository.`,
      });
    }
    if (pull.state !== 'open') {
      return json(405, { message: 'Pull Request is not mergeable' });
    }
    if (pull.requiresMergeQueue) {
      return json(405, {
        message:
          'Repository rule violations found\n\nChanges must be made through the merge queue',
      });
    }
    if (body.sha && body.sha !== pull.headSha) {
      return json(409, {
        message: 'Head branch was modified. Review and try the merge again.',
      });
    }
    pull.state = 'closed';
    pull.merged = true;
    this.merges.push({
      number: pull.number,
      method: merging,
      sha: pull.headSha,
    });
    return json(200, { sha: 'f'.repeat(40), merged: true, message: 'Merged' });
  }

  /**
   * The owner's account: `GET /user` (with `X-OAuth-Scopes`), `/user/orgs`,
   * `/user/repos`, and creating repositories (`POST /user/repos`,
   * `/orgs/{org}/repos`).
   */
  private accountRoute(request: RecordedRequest): Response | undefined {
    const { method, path } = request;
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (method === 'GET' && path === '/user') {
      return json(
        200,
        { login: this.login, type: 'User' },
        this.scopes === null ? {} : { 'x-oauth-scopes': this.scopes },
      );
    }
    if (method === 'GET' && path === '/user/orgs') {
      return this.page(
        request,
        this.organizations.map((login) => ({ login })),
        this.pageSize,
      );
    }
    if (method === 'GET' && path === '/user/repos') {
      return this.page(
        request,
        this.repositories.map((repository) => this.rawRepository(repository)),
        this.pageSize,
      );
    }
    const org = /^\/orgs\/([^/]+)\/repos$/.exec(path);
    if (method !== 'POST' || (!org && path !== '/user/repos')) {
      return undefined;
    }
    const owner = org
      ? this.organizations.find(
          (login) =>
            login.toLowerCase() === decodeURIComponent(org[1]).toLowerCase(),
        )
      : this.login;
    if (!owner) {
      return json(404, { message: 'Not Found' });
    }
    const name = String(body['name'] ?? '');
    if (this.repositoryByName(owner, name)) {
      return json(422, {
        message: 'Repository creation failed.',
        errors: [
          {
            resource: 'Repository',
            code: 'custom',
            field: 'name',
            message: 'name already exists on this account',
          },
        ],
      });
    }
    const repository = this.addRepository(owner, name, {
      private: body['private'] !== false,
      description:
        typeof body['description'] === 'string' ? body['description'] : null,
    });
    return json(201, this.rawRepository(repository));
  }

  private route(request: RecordedRequest): Response {
    const { method, path } = request;
    const body = (request.body ?? {}) as Record<string, unknown>;
    let match: RegExpExecArray | null;

    const automationResponse =
      this.automationRoute(request) ??
      this.graphqlRoute(request) ??
      this.mergeRoute(request) ??
      this.replyRoute(request) ??
      this.activityRoute(request);
    if (automationResponse) {
      return automationResponse;
    }
    const issueResponse = this.issueRoute(request);
    if (issueResponse) {
      return issueResponse;
    }
    const accountResponse = this.accountRoute(request);
    if (accountResponse) {
      return accountResponse;
    }
    if (
      method === 'GET' &&
      (match = /^\/repos\/([^/]+)\/([^/]+)\/git\/ref\/heads\/(.+)$/.exec(path))
    ) {
      const found = this.repositoryByName(
        decodeURIComponent(match[1]),
        decodeURIComponent(match[2]),
      );
      if (!found) {
        return json(404, { message: 'Not Found' });
      }
      const branch = match[3].split('/').map(decodeURIComponent).join('/');
      let commit: string;
      try {
        commit = this.headSha(found.repository, branch);
      } catch {
        return json(404, { message: 'Not Found' });
      }
      return json(200, {
        ref: `refs/heads/${branch}`,
        object: { type: 'commit', sha: commit },
      });
    }
    if ((match = /^\/repos\/([^/]+)\/([^/]+)\/pulls(?:\/(\d+))?$/.exec(path))) {
      const found = this.repositoryByName(
        decodeURIComponent(match[1]),
        decodeURIComponent(match[2]),
      );
      if (!found) {
        return json(404, { message: 'Not Found' });
      }
      const { repository } = found;
      if (method === 'GET' && match[3]) {
        const pull = this.pulls.find(
          (entry) =>
            entry.repositoryId === repository.id &&
            entry.number === Number(match?.[3]),
        );
        return pull
          ? json(200, {
              ...this.rawPull(pull),
              mergeable: pull.mergeable === undefined ? true : pull.mergeable,
              mergeable_state: pull.mergeableState ?? 'clean',
            })
          : json(404, { message: 'Not Found' });
      }
      if (method === 'GET') {
        const head = request.query.get('head')?.split(':')[1];
        const base = request.query.get('base');
        const state = request.query.get('state') ?? 'open';
        return json(
          200,
          this.pulls
            .filter(
              (entry) =>
                entry.repositoryId === repository.id &&
                (!head || entry.head === head) &&
                (!base || entry.base === base) &&
                (state === 'all' || entry.state === state),
            )
            .map((entry) => this.rawPull(entry)),
        );
      }
      const head = String(body['head']);
      if (!this.headExists(repository, head)) {
        return json(422, {
          message: 'Validation Failed',
          errors: [{ resource: 'PullRequest', field: 'head', code: 'invalid' }],
        });
      }
      if (
        this.pulls.some(
          (entry) =>
            entry.repositoryId === repository.id &&
            entry.head === head &&
            entry.state === 'open',
        )
      ) {
        return json(422, {
          message: 'Validation Failed',
          errors: [
            {
              resource: 'PullRequest',
              code: 'custom',
              message: `A pull request already exists for ${repository.owner}:${head}.`,
            },
          ],
        });
      }
      const pull: FakePullRequest = {
        number: this.pulls.length + 1,
        repositoryId: repository.id,
        title: String(body['title']),
        body: String(body['body'] ?? ''),
        head,
        base: String(body['base']),
        draft: Boolean(body['draft']),
        state: 'open',
        merged: false,
        createdAt: new Date().toISOString(),
        headSha: this.headSha(repository, head),
      };
      this.pulls.push(pull);
      return json(201, this.rawPull(pull));
    }
    return json(404, { message: `Fake GitHub: no route ${method} ${path}` });
  }
}
