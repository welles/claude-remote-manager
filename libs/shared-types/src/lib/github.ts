/**
 * GitHub integration as the owner: the app uses the owner's own `gh`
 * login, so it sees the repositories they can access and acts as them.
 */

/** An account the owner can create repositories in. */
export interface GitHubAccountDto {
  login: string;
  /** The owner's own account or one of their organizations. */
  type: 'User' | 'Organization';
}

/**
 * The GitHub repository to create for a new project, named like it. It
 * starts with a README, so it has a default branch to clone.
 */
export interface NewGitHubRepository {
  /** The owner's login or one of their organizations. */
  owner: string;
  /** Default: private. */
  private?: boolean;
}

/** Response of `GET /api/github/status`. */
export interface GitHubStatusDto {
  /** GitHub is on (it is off only in tests and some development setups). */
  configured: boolean;
  /** Why GitHub is not usable, e.g. `gh` is not logged in. */
  problem: string | null;
  /** The owner's GitHub login. */
  login: string | null;
  /** OAuth scopes of the token; `null` when GitHub does not report them. */
  scopes: string[] | null;
  /** Scopes the app needs that the token lacks (`gh auth refresh -s …`). */
  missingScopes: string[];
  /** The owner's account first, then their organizations. */
  accounts: GitHubAccountDto[];
  /** Repositories the owner can access; `null` if unknown. */
  repositoryCount: number | null;
  /** GitHub could not be asked (unreachable, rate limit, ...). */
  error: string | null;
}

/** A repository the owner can access. */
export interface GitHubRepositoryDto {
  /** GitHub's repository ID (stable across renames). */
  id: number;
  owner: string;
  name: string;
  /** `owner/name`. */
  fullName: string;
  private: boolean;
  archived: boolean;
  defaultBranch: string | null;
  description: string | null;
  pushedAt: string | null;
  htmlUrl: string;
  /** ID of the registered repository in this app, if registered. */
  registeredRepositoryId: string | null;
}

/** Response of `GET /api/github/repositories?query=&page=&perPage=`. */
export interface GitHubRepositoryListResponse {
  repositories: GitHubRepositoryDto[];
  /** Matches of the query. */
  total: number;
  page: number;
  perPage: number;
  /** When the list was fetched from GitHub (it is cached briefly). */
  fetchedAt: string;
}

/**
 * Body of `POST /api/repositories/:id/github`: gives a local project a
 * GitHub repository as remote and pushes its branches there. `create` makes
 * a new repository in the owner's account or one of their organizations;
 * `attach` uses an existing, empty repository the owner can access.
 */
export type ConnectGitHubRequest =
  | {
      mode: 'create';
      /** The owner's login or one of their organizations. */
      owner: string;
      /** Repository name; the project's name if omitted. */
      name?: string;
      /** Default: private. */
      private?: boolean;
      description?: string;
    }
  | {
      mode: 'attach';
      /** GitHub repository ID from `GET /api/github/repositories`. */
      githubRepositoryId: number;
    };

/**
 * The GitHub login in the UI (`gh auth login --web`): `starting` until `gh`
 * prints the device code, `waiting` until the owner entered it on GitHub,
 * then `done` or `failed`; `idle` when none ran since the start.
 */
export type GitHubLoginStatus =
  | 'idle'
  | 'starting'
  | 'waiting'
  | 'done'
  | 'failed';

/** Response of `GET`/`POST /api/github/login`. */
export interface GitHubLoginDto {
  status: GitHubLoginStatus;
  /** The page to enter the code on (`https://github.com/login/device`). */
  url: string | null;
  /** The one-time code to enter there. */
  userCode: string | null;
  error: string | null;
}
