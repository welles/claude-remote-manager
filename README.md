# Claude Remote Manager

A self-hosted web frontend for managing Claude Code sessions on a home server: sessions that
work on several repositories at once, each in its own clone of the repository, with live chat, diffs and
cleanup. It is not a sandbox for the owner: it runs in a container (see
[Running in Docker](#running-in-docker)) as one user with `sudo`, and a session can do
everything Claude Code started by that user in a terminal can do, with the container's
`~/.claude`, SSH keys and the owner's GitHub login and rights; the app adds session management,
per-session clones, PR automation, notifications, previews and the mobile UI on top. See
[docs/specification.md](docs/specification.md) (German) for the full specification.

Current state: repositories are chosen from GitHub, which the app uses as the owner with
their `gh` login (or registered by clone URL), local projects by name; sessions run through the Claude Agent SDK in their own
clones of one or more repositories (or in a scratch directory) and stream to the chat view,
where Claude's approval requests, questions and plans are answered; model and permission mode
are chosen per session and switchable while it runs; messages sent while Claude works are
queued; Claude's task list, the context window and the account's plan limits are shown; every
file change appears as a diff in the history and in approvals, new commits as a card on the
tool call that made them, and a changes page shows the whole session's diff and commits per
repository and file (each commit with its own diff), a files page its directories (changed files
marked); images and other files can be attached to messages, files of the
session referenced with `@`, Claude Code's slash commands and skills completed after `/`,
Claude Code's suggested next message as placeholder of the input (Tab takes it, Send sends it),
GitHub issues and pull requests with `#` (Claude gets their
content as untrusted context), and Claude shows files to the user with `show_file`; session
branches are pushed and pull requests created by button, or by Claude (as the session's
permission mode allows, up to `bypassPermissions`); usage is recorded per request. Sessions notify the user over Web Push
(approvals with Allow and Deny right in the notification), and the web app is an installable
PWA with an offline shell, badge, shortcuts and a share target. Per open pull request,
autofix continues the session when CI fails, reviewers with write access comment or the pull
request has merge conflicts (Claude rebases it onto the base branch and force-pushes with a lease),
automerge merges once CI is green, nobody requests changes and no review thread is open
(no approval needed; Claude can pause it for the owner's decision, or merge it itself with
`merge_pull_request`; Claude turns the switches on when asked, with `set_pr_automation`), the
review loop repeats independent reviews and fixes until a review finds nothing above nits
before automerge may merge, and
autoclose (a switch of the session) ends it and removes its clones once none of its pull
requests is open any more (see [PR automation](#pr-automation)). Dev servers Claude starts become previews on host names
of their own, opened as links or embedded (see [Previews](#previews-of-dev-servers)).
Claude Code sessions running elsewhere under Remote Control can be read along and sent messages,
if turned on (see [Remote Control sessions](#remote-control-sessions)).
Claude names each session with `set_session_title` once it knows what it is about and keeps
the title up to date, unless the user chose one. Sessions are renamed, archived, searched (titles, repositories, branches and the
conversation), cleaned up (push, merge into a local project, discard or keep their clones) and
deleted (archived ones also several at once); local projects no session uses can be deleted;
leftover directories of the workspace are found and removed; usage and theoretical
API cost are charted per day, week and month (see [Managing sessions](#managing-sessions)).

## Workspace layout

Nx monorepo with npm:

| Path                    | Contents                                                                     |
| ----------------------- | ---------------------------------------------------------------------------- |
| `apps/web`              | Angular app (standalone components, Angular Material, SCSS, Vitest)          |
| `apps/api`              | NestJS backend (Jest); serves the built web app and the API under `/api`     |
| `libs/shared-types`     | Types shared by both apps, imported as `@claude-remote-manager/shared-types` |
| `claude-md/`            | The global `CLAUDE.md` for sessions: shared part and container part          |
| `Dockerfile`, `docker/` | The image: entrypoint, Nix config, smoke test (see Running in Docker)        |
| `flake.nix`             | Development shell (Node.js 24)                                               |

## Development

Requires Node.js 24 and npm.

```sh
npm ci
npm start              # web app on http://localhost:4200, starts the API (port 3000) too
npm run start:api      # API only
# both set AUTH_MODE=none (local development)
npm run check          # lint, test and build all projects, as in CI
npm run lint           # or: npm test, npm run build
npm run format         # Prettier
npm run db:generate    # SQL migration after changing apps/api/src/app/db/schema.ts
```

The scripts wrap Nx; use `npx nx <target> <project>` for a single project, e.g. `npx nx test web`.

The Angular dev server proxies `/api`, including the WebSocket, to the API
(`apps/web/proxy.conf.json`). In production the API serves the built web app itself from
`WEB_ROOT`.

### Engine updates

New models come with a newer Claude Agent SDK, which bundles Claude Code. The workflow
`update-engines.yml` runs weekly (Mondays 05:00 UTC) and by hand (Actions → Update engines → Run
workflow). For `@anthropic-ai/claude-agent-sdk` and `@openai/codex` it opens or updates one pull
request each on `deps/engine-<id>` when npm has a newer version. The pull request changes the root
and `apps/api` package.json and package-lock.json. Same-major updates get the label
`engine-automerge`, and `merge-engine-updates.yml` squash-merges them once CI passed for their
head commit; the Claude review does not run on these. A new major version gets the label
`claude-review` (reviewed on every push) and is left for a manual merge. Closing a pull request
without merging skips that version. Fix commits pushed to an open one after red CI are kept; once
CI has finished on such a commit, the pull request loses `engine-automerge`, gets `claude-review`
and is merged by hand. A pull request behind main is rebuilt (the merge workflow starts
update-engines.yml, also after each merge) instead of merged. A failed merge run (for example an
expired token) has to be re-run by hand. Both workflows need the Actions secret
`ENGINE_UPDATE_TOKEN`, a fine-grained token for this repository with Contents and Pull requests
read/write; renew it before it expires. Pushes made with the workflows' own token would start no
CI. CI catches build and type breaks, not runtime changes of the engines.

### Trying it locally

Sessions use the Claude account that Claude Code is logged in with (`claude auth status`; the
config directory is `~/.claude` or `CLAUDE_CONFIG_DIR`). Never an API key.

```sh
npm start                        # then open http://localhost:4200
```

Set the git author name and email first, `CRM_GIT_AUTHOR_NAME=… CRM_GIT_AUTHOR_EMAIL=… npm start`
(commits in session clones are made with them). Add a repository on the Repositories page (from GitHub if `gh`
is logged in, see [GitHub](#github); or any clone URL git can use with the credentials of your
shell, or a local path), then start a session on it with a short prompt (choose Haiku to
keep it cheap), watch the answer stream in, send a follow-up, restart the API and send another
message: the session is resumed. Mirrors, session clones and scratch directories live in
`~/.local/share/claude-remote-manager/workspace` by default, outside this repository; the
database lives in `data/db` of this repository (gitignored).

For GitHub, log in with `gh auth login` first (the API uses that login); `GITHUB=off`
starts it without GitHub. The Settings page's login is meant for the container: it stores the
token in `gh`'s `hosts.yml` (not a keyring) and runs `gh auth setup-git` on your global git
configuration.

In development the API and the sessions run as you, with
your `~/.claude` and your global git configuration: credentials, and settings such as commit
signing, apply in session clones too, as in a terminal. `API_GIT_CONFIG_GLOBAL` gives
the API's own git commands on mirrors a configuration of their own; `GIT_CONFIG_GLOBAL` would
apply to the sessions as well. The tests never use your git configuration (each test runs git
with its own).

Start the API from a normal shell. Started from inside a Claude Code session it inherits that
session's `CLAUDE_*`/`ANTHROPIC_*` variables and passes them on to the sessions it runs.

### Environment variables of the API

| Variable                       | Default (development)                                                                            | Purpose                                                                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                         | `3000`                                                                                           | HTTP and WebSocket port                                                                                                                                                           |
| `DB_DIR`                       | `data/db` in the working directory                                                               | SQLite database `claude-remote-manager.sqlite`                                                                                                                                    |
| `FILES_DIR`                    | `$DB_DIR/files`                                                                                  | The API's own files: attachments, snapshots of shown files (not for sessions)                                                                                                     |
| `WORKSPACE_DIR`                | `~/.local/share/claude-remote-manager/workspace`                                                 | `repos/`, `sessions/`, `scratch/` on one filesystem; `attachments/` (attached files for sessions)                                                                                 |
| `SETUP_SCRIPT_TIMEOUT_MINUTES` | `15`                                                                                             | Setup scripts are stopped after this long                                                                                                                                         |
| `SESSION_IDLE_TIMEOUT_MINUTES` | `60`                                                                                             | Close Claude Code processes idle this long (never while the session has previews); `0` keeps them                                                                                 |
| `CLAUDE_CODE_EXECUTABLE`       | the binary bundled with the Agent SDK                                                            | Other Claude Code executable for the sessions                                                                                                                                     |
| `CLAUDE_CONFIG_DIR`            | `~/.claude`                                                                                      | Read by Claude Code: login, settings, skills, plugins, MCP servers, transcripts                                                                                                   |
| `CODEX_EXECUTABLE`             | the binary of the pinned `@openai/codex`, else `codex` on the PATH                               | Other Codex executable for Codex sessions (see [Codex](#codex))                                                                                                                   |
| `CODEX_HOME`                   | `~/.codex`                                                                                       | Codex home the ChatGPT accounts share; their own homes are below it                                                                                                               |
| `CODEX_INSTRUCTIONS_FILE`      | none                                                                                             | Rules for all sessions that Codex gets first in its developer instructions                                                                                                        |
| `MEMORY_DIR`                   | `$CLAUDE_CONFIG_DIR/repository-memory`, without it `~/.local/share/claude-remote-manager/memory` | Claude Code's auto-memory per repository (image: `/data/memory`)                                                                                                                  |
| `CRM_GIT_AUTHOR_NAME`          | none (sessions with repositories are refused)                                                    | Author name of the commits in session clones (with `CRM_GIT_AUTHOR_EMAIL`)                                                                                                        |
| `CRM_GIT_AUTHOR_EMAIL`         | none                                                                                             | Author email of the commits in session clones                                                                                                                                     |
| `GITHUB`                       | `on`                                                                                             | `off` runs without GitHub (no `gh` needed)                                                                                                                                        |
| `GH_EXECUTABLE`                | `gh` on the PATH                                                                                 | The GitHub CLI the API asks for the owner's token (`gh auth token`)                                                                                                               |
| `AUTH_MODE`                    | none, required                                                                                   | `cloudflare-access` or `none`, see [Authentication](#authentication)                                                                                                              |
| `CF_ACCESS_TEAM_DOMAIN`        | none                                                                                             | Team domain (`<team>.cloudflareaccess.com`) for `cloudflare-access`                                                                                                               |
| `CF_ACCESS_AUD`                | none                                                                                             | Application Audience (AUD) tag(s), comma-separated                                                                                                                                |
| `CF_ACCESS_ALLOWED_EMAILS`     | none (everyone Access lets in)                                                                   | Optional comma-separated email allowlist                                                                                                                                          |
| `SESSION_PATH`                 | the API's `PATH`                                                                                 | `PATH` of session processes (the user's profiles; may hold directories sessions can write)                                                                                        |
| `LISTEN_ADDRESS`               | all interfaces                                                                                   | Address the server listens on                                                                                                                                                     |
| `INTERNAL_API_URL`             | `http://127.0.0.1:$PORT`                                                                         | How processes on this machine reach the API; its port is never exposed as a preview                                                                                               |
| `SESSION_INSTRUCTIONS_FILE`    | none                                                                                             | Markdown appended to Claude Code's system prompt in every session (the image's instructions)                                                                                      |
| `EXTRA_INSTRUCTIONS_FILE`      | none                                                                                             | Container only: Markdown the entrypoint appends to the image's session instructions (the deployment's part)                                                                       |
| `API_GIT_CONFIG_GLOBAL`        | none (the environment's `GIT_CONFIG_GLOBAL`)                                                     | `GIT_CONFIG_GLOBAL` of the API's own git commands on mirrors only                                                                                                                 |
| `WEB_ROOT`                     | `public` next to the bundle                                                                      | Built web app served by the API                                                                                                                                                   |
| `ALLOWED_HOSTS`                | none (loopback names are always allowed)                                                         | Comma-separated host names the server answers to                                                                                                                                  |
| `ALLOWED_ORIGINS`              | `http://localhost:4200` outside production                                                       | Comma-separated origins besides the server's own                                                                                                                                  |
| `PUBLIC_URL`                   | none                                                                                             | Public URL of the app, e.g. `https://crm.example.com`: its host is allowed; the Web Push contact                                                                                  |
| `SESSION_STALL_MINUTES`        | `15`                                                                                             | A running turn without any event this long "hangs" (notification); `0` never                                                                                                      |
| `VAPID_PRIVATE_KEY_FILE`       | none (keys generated into `DB_DIR`)                                                              | File with the VAPID private key (base64url), to use own keys                                                                                                                      |
| `CRM_SECRET_VAPID_PRIVATE_KEY` | none                                                                                             | The VAPID private key itself, instead of the file                                                                                                                                 |
| `SECRETS_KEY_FILE`             | `$DB_DIR/secrets.key` (created on first use)                                                     | Key (32 bytes, Base64 or hex) of the secrets                                                                                                                                      |
| `CRM_SECRET_SECRETS_KEY`       | none                                                                                             | The key itself, instead of the file                                                                                                                                               |
| `SECRET_FILES_DIR`             | `$TMPDIR/crm-secret-files`                                                                       | Files of secrets sessions received, per session; emptied at startup                                                                                                               |
| `VAPID_PUBLIC_KEY`             | derived from the private key                                                                     | Optional; checked against the private key                                                                                                                                         |
| `VAPID_SUBJECT`                | `PUBLIC_URL` if https, else a placeholder `mailto:`                                              | Contact for the push services (`mailto:` or `https:`)                                                                                                                             |
| `PR_TRUSTED_BOTS`              | none                                                                                             | Bot logins (`name[bot]`, comma-separated) that count like write access (autofix)                                                                                                  |
| `PR_POLL_INTERVAL_SECONDS`     | `120`                                                                                            | How often open pull requests with automation are read from GitHub; `0` off, else >= 30                                                                                            |
| `PREVIEW_URL`                  | none (previews off; `npm start`: `http://preview.localhost:3000`)                                | Base of preview host names, e.g. `https://preview.example.com`, see [Previews](#previews-of-dev-servers)                                                                          |
| `PREVIEW_ACCESS_AUD`           | none, required with `cloudflare-access` and `PREVIEW_URL`                                        | Audience tag(s) of the previews' own Access application; never one of `CF_ACCESS_AUD`                                                                                             |
| `DESKTOP_DISPLAY`              | none (desktop off)                                                                               | Local X display shown on the Desktop page, e.g. `:10`, see [Desktop](#desktop-in-the-browser)                                                                                     |
| `DESKTOP_XAUTHORITY`           | `~/.Xauthority`                                                                                  | X authority file of the display                                                                                                                                                   |
| `X11VNC_EXECUTABLE`            | `x11vnc`                                                                                         | VNC server of the desktop                                                                                                                                                         |
| `WMCTRL_EXECUTABLE`            | `wmctrl`                                                                                         | Window list and activation                                                                                                                                                        |
| `SYSTEMD_RUN_EXECUTABLE`       | `systemd-run`                                                                                    | Starts Chrome as a unit of the user's service manager                                                                                                                             |
| `DESKTOP_CHROME`               | `off`                                                                                            | `on`: Claude Code sessions run with `--chrome`, Chrome is started on the desktop when needed                                                                                      |
| `CHROME_EXECUTABLE`            | `google-chrome-stable`                                                                           | Chrome with `DESKTOP_CHROME=on`                                                                                                                                                   |
| `CHROME_USER_DATA_DIR`         | `~/.config/google-chrome`                                                                        | Chrome's profile directory (its `SingletonLock` tells whether Chrome runs)                                                                                                        |
| `CHROME_BRIDGE`                | `off`                                                                                            | `on`: Claude Code sessions run with `--chrome` and find a Chrome of the same account through the bridge (see [Claude in Chrome](#claude-in-chrome)); not with `DESKTOP_CHROME=on` |

Secrets of the app are never passed to the processes it starts (Claude Code, setup scripts,
its own git commands): every variable named `CRM_SECRET_*` is removed, plus a registry of fixed
names in `apps/api/src/app/common/child-environment.ts` (`ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN`, and `CLAUDE_CODE_OAUTH_TOKEN`, which only Claude Code gets). New
secrets must use the `CRM_SECRET_` prefix, so a forgotten registration still keeps them out.

### Authentication

`AUTH_MODE` has no default; the API refuses to start without it.

- `cloudflare-access` (production): the API verifies the Cloudflare Access token of every HTTP
  request and WebSocket upgrade itself, also for the static web app: header
  `Cf-Access-Jwt-Assertion`, cookie `CF_Authorization` as fallback. Verified as Cloudflare
  documents it: RS256 signature with the team's keys from
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (cached; a token with an
  unknown key ID makes the API re-read them, at most every 30 s, so key rotations need no
  restart), issuer `https://<team>.cloudflareaccess.com`, audience = `CF_ACCESS_AUD`,
  expiry and not-before (one minute of clock skew), and optionally `CF_ACCESS_ALLOWED_EMAILS`.
  Refusals are `401` with `WWW-Authenticate: CloudflareAccess` and a JSON body with a
  machine-readable `reason` (`access_token_missing`, `access_token_expired`,
  `access_token_invalid`), or `403` with `access_email_not_allowed`, so the web app can tell
  an expired Access session from other errors.
- `none` (local development only): no authentication; the API logs a warning at startup.

Why the API checks the token although Access sits in front: anything that reaches the API's
port without going through Cloudflare (another process on the machine, the local network) would
otherwise drive the API, e.g. push a session branch without the user's approval.

Exempt, each with its own protection (`AUTH_EXEMPT_ROUTES` in
`apps/api/src/app/auth/authenticator.ts`): only `GET /api/health` (no data).
The notification routes (settings, devices, tests, the approval buttons) are not exempt.

**Session processes do not call the API.** Connections from a session process are refused
with `403` (`session_process_refused`) except on the health check, in either auth mode, so a
session cannot, for example, answer its own approval requests. The client socket is looked up
in the kernel's socket table (`/proc/net/tcp*`, by ports and addresses: over loopback and to
the machine's own addresses alike); connections from elsewhere (the tunnel on another host)
have none there and are never refused. Sessions run as the API's user, so the socket must
belong to that user and be held by a process the API started
(`apps/api/src/app/auth/session-processes.ts`): one that descends from the API's process, or,
when the API runs in a systemd service, one in the service's cgroup (that covers processes
that detached with `setsid` or a double fork). The user's other programs on the machine (a
browser, a terminal's `curl`, the Angular dev server's proxy in development) are not refused.

This is a guard against a session using the API by accident or on a whim, not a boundary: with
the user's rights a session can leave the cgroup (`systemd-run --user`), call the API as
another user (`sudo curl …`), or read the database
and the app's secrets. Still open with `AUTH_MODE=none`: every other process that can reach the
port.

### Request guard

The API has no login of its own and drives an agent with tools, so every HTTP request and
WebSocket upgrade passes a guard (`apps/api/src/app/security`):

- The `Host` header must be a loopback name (`localhost`, `127.0.0.1`, `::1`, `*.localhost`),
  a name in `ALLOWED_HOSTS` or the host of an `ALLOWED_ORIGINS` entry. This stops DNS
  rebinding. **In production set `ALLOWED_HOSTS` to the public host name**, e.g.
  `ALLOWED_HOSTS=crm.example.com`, or every request through the tunnel is refused with 403.
  Names in the preview domain (`PREVIEW_URL`) are never the app's, also not as `*.localhost`;
  the preview gateway answers them before the guard (see
  [Previews](#previews-of-dev-servers)).
- A request with an `Origin` header must come from the same origin (`Origin` host equals
  `Host`) or from `ALLOWED_ORIGINS`; `Origin: null` and preview origins are refused. Browsers send `Origin` on
  every WebSocket upgrade and on cross-site or non-GET requests.
- `Sec-Fetch-Site`: requests to the API (`/api`, any method) and WebSocket upgrades from a
  browser are accepted only as `same-origin` (the app, its service worker, its frames: the
  shown-file frame's request is made by the app's page) or `none` (a typed or bookmarked URL,
  e.g. a shown file opened in a new tab); `same-site` and `cross-site` are refused with 403,
  also for GETs without `Origin`. This matters for previews of dev servers: they are the same
  site as the app, so the browser attaches the app's cookies to their `<img>`, `<script>` and
  no-cors requests, which carry no `Origin`; the API does not have to rely on no GET route
  ever having an effect. Origins in `ALLOWED_ORIGINS` are other sites on purpose and exempt.
  Outside `/api` (the web app's pages, which Cloudflare Access redirects back to cross-site)
  only POSTs and other state-changing requests are refused this way. Non-browser clients such
  as curl or a health check send no such header and work unchanged. One edge
  case: an API URL opened in a tab while the Access session had expired comes back from the
  Access login as a cross-site redirect and is refused; open it again from the app.
- Request bodies must be `application/json` (415 otherwise), so HTML forms on other sites
  cannot post to the API. The only exception is the upload of attachments
  (`POST /api/attachments`), which takes `image/png`, `image/jpeg`, `image/gif`, `image/webp`
  or `application/octet-stream` bodies (any other file, its own type in `X-Media-Type`) and
  nothing else (`RAW_BODY_ROUTES`): forms cannot send these types, and a foreign page's `fetch`
  with them needs a CORS preflight, which the API never answers.

Routes that need another protection would be exempted in `REQUEST_GUARD_EXEMPT_ROUTES`; there
are none. The PWA's share target needs no exemption: the operating
system's form post (`POST /share-target`, multipart) is taken by the service worker and never
reaches the API (see [Web app (PWA)](#web-app-pwa)); without a service worker the post
finds no route (404).

The web app's pages (everything outside `/api`) carry a Content Security Policy (`APP_CSP` in
`apps/api/src/app/configure-app.ts`): scripts only from the app's own files (the production
build inlines none; critical CSS inlining is off for that), images only from the app, `data:`
and `blob:`, connections (API, WebSocket) and frames only to the app's origin (frames also from the
preview hosts, with `PREVIEW_URL`), no plugins, no
`<base>` elsewhere, and the app itself may not be framed. Styles need `'unsafe-inline'`
because Angular inserts component styles at runtime. The service worker and the manifest need
nothing beyond `worker-src 'self'` and `manifest-src 'self'` (both same-origin). Rendered Markdown (Claude's messages,
plans, shown Markdown files) never loads remote resources either: images other than `data:`
become links (also from raw HTML), and links open in a new tab without referrer. Otherwise
content from a repository or a web page could make Claude write an image URL that sends data
to any server as soon as the message renders.

## Sessions

```
browser ──REST /api/sessions──▶ SessionsController ─┐
   ▲                                                ▼
   └──WebSocket /api/ws──── SessionsGateway ◀── SessionsService ──▶ AgentRunner (Agent SDK query)
                                                    │                     │
                                     SQLite (sessions, usage)    Claude Code process per session
```

- `POST /api/sessions` creates a session in status `preparing` and returns it. Its clones
  (or scratch directory) are created and the setup scripts run (see
  [Repositories and session clones](#repositories-and-session-clones)); then a Claude Code
  process starts through the Agent SDK in streaming-input mode with the prompt. The main
  repository's clone is the working directory (until Claude switches, see
  [Switching the working directory](#switching-the-working-directory)), the other clones are
  additional directories.
  The process stays alive
  for follow-up messages; several sessions run side by side. The process is an internal
  detail: it is closed after `SESSION_IDLE_TIMEOUT_MINUTES` without activity (not while the
  session has previews, see [Previews](#previews-of-dev-servers)) and when the server stops,
  and the next message starts it again with the SDK's resume option.
- SDK messages are mapped to session events (`libs/shared-types/src/lib/session-events.ts`):
  streamed text deltas, complete text blocks, tool calls and results, permission denials,
  notices, errors, turn results with usage, context usage and prompt suggestions. The server keeps an event log
  per session while it has a process or subscribers. A client that subscribes gets the whole
  log, or after a reconnect only the events after its last position (`logId` and `seq`), plus
  the text of blocks still streaming; then live events.
- History: conversation events come from Claude Code's transcript (`getSessionMessages`).
  Events the app produces itself (permission decisions, errors, notices, turn results,
  context usage, prompt suggestions) are stored in the `session_events` table and merged in at their place in
  the transcript (an event whose place is unknown stays after the stored event before it, or at
  the end if it is the newest). Status changes and text deltas are live-only. The Agent SDK returns
  transcript messages without timestamps, so rebuilt conversation events have `at: null`.
  An unused session's log is released and rebuilt this way when it is opened again.
- Compaction: `getSessionMessages` returns only what Claude still has, i.e. the conversation from
  the last compaction on. For a compacted session the app also reads the transcript file
  (`projects/*/<session>.jsonl`) and has the SDK read the part before each compaction from its
  entries (option `sessionStore`, alpha), so the view and the search have the whole conversation.
  The file's format is not documented; if this fails, the server logs a warning and the history
  starts at the last compaction as before. The conversation shows a line at each compaction, with
  the summary Claude goes on with to expand (event `conversation.compacted`).
- Status: `preparing` (clones and setup scripts; messages are refused until it is done),
  `running` (Claude works on a turn), `waiting` (waits for the user, whether or not a process
  is alive; `waitingFor` says for what: `message`, the next message; `permission`, an answer to
  an approval request, question or plan of the running turn; `setup`, a decision about the first
  message after a failed setup script, see below; `background`, nothing from the user: the
  turn is over, but background tasks Claude started (subagents, background commands, monitors,
  workflows; `background_tasks_changed` without ambient ones) still run, Claude Code continues
  on its own when they report back (shown as running, for at most 30 minutes after the turn,
  so a task that never ends such as a dev server does not hold it; the process is not closed for
  idleness; after the last one ended the session stays `background` for up to 30 seconds for
  the turn Claude Code starts with the report, which is `running`; "finished" is notified only
  after that; Claude can also say it itself with the tool `set_waiting_state`: `user` makes it
  `message` despite running tasks, `work` with a short reason (`waitingReason`, shown as the
  status) makes it `background` until the next turn, for at most 30 minutes after the turn;
  dropped after Stop, an error or a queued message; also `background` while the session waits
  for the CI of one of its open pull requests, ahead of Claude's `user`: the checks of the head
  commit run (at most 60 minutes after they were first read), for a minute after a push to its
  branch (noted right after Claude's `git push`, before GitHub reports the new head) or a new
  head commit until GitHub lists its checks (a repository without CI therefore shows it for a
  minute after each push), and with autofix (or during a turn or while Claude said `work`) after they settled
  until the PR automation looked at them (at most 2 minutes), so that its run, ready message
  or wake follows without `message` in between. CI that settled while Claude said `work`
  (or during the turn that ended with it), passed or not, wakes Claude with an app message
  naming each such pull request's head commit
  and how many checks passed, once no CI of the session runs any more and an app message may
  start a turn (no review to report first; Claude's background tasks do not hold it back), unless a run, ready message
  or merge started a turn, or the pull request is in a merge queue (its merge wakes Claude);
  `waitingReason` is then `CI of #12`, a message or an app
  message can still be sent, the process may still be closed for idleness, and such sessions
  are polled for the checks of those pull requests like viewed ones; "finished" is notified
  once per turn, not when such a wait began without a turn; also `background`, with
  `waitingReason` `Reviewing` unless Claude gave its own, while an independent review of the
  session runs); `limit`, the subscription's usage limit
  (5-hour or weekly window) ended the last turn (Claude Code's `rate_limit` error): the session
  continues by itself once the limit has reset, see [Usage limit](#usage-limit)), `finished`
  (ended with "End session", `POST /api/sessions/:id/end` or the `session.end` frame) and
  `failed` (a clone could not be created, or the process could not start or ended with an
  error during a turn). A message to a finished or failed session resumes it, unless its
  directories are gone (failed preparation, removed clones). A turn
  cut off by a server stop is recorded with a notice and the session waits again; on shutdown
  the server waits up to 5 seconds for the Claude Code processes to exit.
- Usage: every result message's tokens (input, output, cache write, cache read) and the SDK's
  theoretical cost in USD are stored per request and model in `usage_records`; the session
  shows the totals (see [Usage and cost](#usage-and-cost)). Context window usage is read from Claude Code (no API request) during a
  turn (at most every 5 s, live only) and after each turn (stored), so it survives reloads.
- Background tasks: the session lists every background task of its Claude Code process that
  runs now (`runningTasks` on the session, from `background_tasks_changed`, ambient ones such
  as watchers too, marked; with the task type, description, the subagent's type, the subagent
  that started it and when the app first saw it), during a turn as well as after it. The UI
  shows them in the session details ("Background tasks", a chip in the strip leads there);
  each has a Stop button that asks first and calls
  `POST /api/sessions/:id/background-tasks/:taskId/stop` (Claude Code's `stopTask`; 404 for a
  task that does not run, 409 without process or when Claude Code refuses, success when the
  task ended meanwhile). Claude Code reports the stopped task to Claude, which may go on by
  itself. Descriptions are masked like the log; a task's own tasks follow it; the list is
  empty while the process closes. The strip's chip is left out while the state chip already
  names the tasks ("2 background tasks"), which then leads to them. Each task takes one
  monospace line (the description truncated, its age beside it); a tap expands it to the full
  description with kind, "watcher" and "since", and a tooltip shows the same on hover. Codex
  reports no background tasks.
- Approvals: see [Approval requests](#approval-requests).
- Model and permission mode: chosen when the session is created and switchable at any time
  (`PATCH /api/sessions/:id` or the `session.update` frame): a running process switches right
  away (`setModel`, `setPermissionMode`), otherwise the next process starts with it. The models
  are the list Claude Code reports for the account (`GET /api/models`, read through a
  short-lived Claude Code process without prompt, cached for an hour; the aliases default,
  opus, sonnet and haiku if that fails). Modes offered: `default` (ask), `acceptEdits`, `auto`,
  `plan`, `dontAsk` and `bypassPermissions` ("Bypass (dangerous)": everything runs without
  asking, with all the rights of the user the sessions run as; marked in the attention colour in
  the mode control and the status strip). Every process is started with
  `allowDangerouslySkipPermissions` (`--allow-dangerously-skip-permissions`), which only makes
  the mode available, also for a switch while it runs; a user's or project's
  `disableBypassPermissionsMode` setting still applies (the session then runs in `default`,
  override reason `bypass_unavailable`). Mode changes Claude Code makes itself (entering plan
  mode, approving a plan) are taken over from its `status`/`init` messages. Changes are logged
  as `settings.changed` events. The new-session form preselects `auto` and always sends the
  chosen mode; a `POST /api/sessions` without `permissionMode` gets `default`.
- Auto mode (`auto`): Claude Code's classifier approves or blocks each tool use and asks the
  user through `canUseTool` only when it cannot decide; plan mode stays without it
  (`useAutoModeDuringPlan: false`). The app adds no limits of its own: `git push`,
  `create_pull_request`, `reply_to_review_thread` and `add_repository` are decided like any tool
  use, by the mode and the
  permission rules (the user's, the project's and those allowed for the session).
- Autofix runs (untrusted GitHub content as context) run in the session's chosen mode with its
  permission rules like any turn, `auto` and `bypassPermissions` included (the owner's
  decision: sessions work on trusted repositories). On top of the mode, the app's narrow
  `git add`/`commit`/`push` allowance (see [git during autofix](#git-during-autofix)) and
  replies with `reply_to_review_thread`, which only touch the session's own pull requests,
  run unasked during the run's turn when Claude Code asks (`canUseTool`). Resolving a thread
  with it (`resolve: true`) runs unasked there only when GitHub's own data shows a push in this
  run since the thread's last comment (never the clone's recorded push): the pull request's
  current head (read from GitHub) is the `after` of the branch's latest push or force push in
  the repository activity (`GET /repos/{owner}/{repo}/activity`, GitHub's
  timestamp), and that push is later than the start of the run (when its message went to
  Claude Code) and than the thread's last comment that is not one of the app's own replies
  (by the owner's login, GraphQL `viewerDidAuthor`, and with the app's marker, see
  [Identity on GitHub](#identity-on-github); per comment the latest of `createdAt`, `publishedAt`, which for a review
  comment is when the review was submitted, and `lastEditedAt`). Missing or malformed data
  counts as not met. Right before resolving, the tool checks again (no newer comment, the
  same head); if that fails it only replies and says the thread stays open. This is a push
  since the comment in this run, not proof that the thread was fixed. Otherwise, and on any
  error, the user gets the approval dialog. In `dontAsk` Claude Code never calls
  `canUseTool`, so these allowances do not apply there.
  Where auto mode is not available (plan, model,
  settings), Claude Code starts in or falls back to `default` and reports it (`status`/`init`);
  the chosen mode stays, and the session's `permissionModeOverride` (`{ mode, reason }`, reason
  `auto_unavailable` or `bypass_unavailable`) says which mode is in effect while the
  process runs. The view shows it in the strip ("Ask (auto unavailable)") and under the mode
  control. Switching a running process to `auto` fails with Claude Code's reason when it cannot
  use it; after a model change the app asks for `auto` again (Claude Code does not return to it
  by itself).
- Queued messages: a message sent while a turn runs (also while it waits for an approval) is
  queued by the app (`message.queued`), not handed to Claude Code, and goes to Claude when the
  turn ends (all queued messages at once; Claude Code may take them as one turn). Until then it
  can be removed (`DELETE /api/sessions/:id/queued-messages/:messageId` or `message.unqueue`).
  "Send now" (`POST /api/sessions/:id/queued-messages[/:messageId]/send` or `queue.send`) stops
  the turn like Stop but keeps the queue: when the stopped turn ends, all queued messages (or
  the one chosen, which moves to the front; the others wait for the end of its turn) go to Claude.
  Stop, ending the session, a failed process or a server stop withdraw the queue
  (`message.dequeued` with `withdrawn`); the view offers the text again. Claude Code's own queue
  would take messages into the running turn earlier, but the SDK has no public way to remove
  one from it, so the app keeps the queue itself.
- Task list: Claude's task list is shown live from its `TaskCreate`/`TaskUpdate` (and, in
  other Claude Code versions, `TodoWrite`) tool calls, so it is rebuilt with the history. The
  bundled Claude Code offers these tools to SDK sessions only with
  `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, which every session process gets.
- Plan limits: the 5-hour, weekly and per-model weekly windows of each account (see
  [Accounts](#accounts)) come from `rate_limit_event` messages of the account's
  sessions and from Claude Code's plan usage request after turns; `GET /api/limits` (all
  accounts, in their order) reads them again through a short-lived process of the account when
  they are unknown or older than 5 minutes (the web app asks every 5 minutes), and a later
  answer drops windows it no longer lists. Changes go to all clients as `account.limits` (with
  the `accountId`). The app bars of the session list and the new-session page show one named
  pill per account that is not logged out, for each provider whose engine the server has, with
  its 5-hour window as a meter (outlined in the error colour from 75 %, filled when exhausted; amber is kept for sessions
  that need the user); the pills are as high as the New session button and scroll sideways
  where they would squeeze out the title; tapping one opens a dialog with
  every window of every account, per-model weekly ones included, with percent, reset time and
  when they were last updated. The session details show the list of the session's account.
- Integrations: each Claude Code process gets the tools `show_file` (always),
  `set_session_title` (unless the user chose the title, see
  [Managing sessions](#managing-sessions)), `add_repository` (always, see
  [Adding repositories to a running session](#adding-repositories-to-a-running-session)),
  `add_branch` (always, see
  [Several pull requests at once](#several-pull-requests-at-once)), `switch_directory` (always,
  see [Switching the working directory](#switching-the-working-directory)) and
  `create_pull_request`, `reply_to_review_thread`, `merge_pull_request`, `set_pr_automation`
  and `request_owner_decision` (when the
  session has a GitHub repository; all in the in-process MCP
  server `crm`), and the auto-memory directory of its main repository. No credentials: git uses
  the user's own (see [Push and pull requests](#push-and-pull-requests)).
- Session files are read by the API only through `apps/api/src/assets/session-files.cjs`, run
  as a session process: it opens the file, checks the real path of what it opened
  (`/proc/self/fd`) against the session's directories and refuses everything else (symlinks
  or `..` out, absolute paths elsewhere, directories, FIFOs, devices). Approval diffs, `@`
  listings of scratch directories and `show_file` use it; git in clones runs as a session
  process as well.
- Settings: sessions get Claude Code's own system prompt and the user, project and local
  settings of the user's configuration directory (`~/.claude`, or `CLAUDE_CONFIG_DIR` where
  set), as in a terminal: login, `CLAUDE.md` files of the working directory and the
  user's, skills, plugins, hooks, memory; the managed policy `/etc/claude-code/CLAUDE.md` is
  always loaded. `SESSION_INSTRUCTIONS_FILE` (the image's description of the container) is
  appended to the system prompt. On top, every process gets `useAutoModeDuringPlan: false`,
  `dialogExpiry: never` (approval requests wait for the user) and no attribution
  (`attribution: { commit: "", pr: "", sessionUrl: false }`, `includeCoAuthoredBy: false`:
  commits and pull requests carry no hint at Claude; the user answers for the code) as flag
  settings.
- MCP servers: as in a terminal (no `strictMcpConfig`): the user's MCP servers, a repository's
  `.mcp.json` as approved in the user's configuration, plugins and the Claude account's
  claude.ai connectors, plus the app's own tools (in-process server `crm`). The app's
  short-lived helper processes (model list, plan usage) start no MCP servers and fetch no
  connectors.

REST: `GET /api/sessions`, `GET /api/sessions/:id`, `POST /api/sessions`,
`PATCH /api/sessions/:id`, `POST /api/sessions/:id/messages`,
`DELETE /api/sessions/:id/queued-messages/:messageId`,
`POST /api/sessions/:id/queued-messages/send`,
`POST /api/sessions/:id/queued-messages/:messageId/send`,
`GET /api/sessions/:id/permission-requests`,
`POST /api/sessions/:id/permission-requests/:requestId`, `POST /api/sessions/:id/interrupt`,
`POST /api/sessions/:id/background-tasks/:taskId/stop`,
`POST /api/sessions/:id/end`, `POST /api/sessions/:id/pending-message/send`,
`POST /api/sessions/:id/setup/rerun`, `POST /api/sessions/:id/repositories`,
`POST /api/sessions/:id/repositories/:repositoryId/addition/retry` (and `/accept`, `/remove`),
`POST /api/sessions/:id/repositories/:repositoryId/push`,
`POST /api/sessions/:id/repositories/:repositoryId/pull-requests`,
`POST /api/sessions/:id/pull-requests/refresh`, `GET /api/repositories`,
`GET /api/repositories/:id`, `POST /api/repositories`, `PATCH /api/repositories/:id`,
`POST /api/repositories/:id/fetch`, `POST /api/repositories/:id/github`,
`GET /api/repositories/:id/deletion`, `POST /api/repositories/:id/delete`,
`GET /api/repositories/:id/branches`, `GET /api/github/status`, `GET /api/github/repositories`,
`GET`/`POST`/`DELETE /api/github/login`, `GET`/`POST /api/ssh-key`, `POST /api/ssh-key/github`,
`GET /api/settings`,
`GET /api/models`, `GET /api/limits`, `GET /api/health`, `GET /api/sessions/:id/diff`,
`GET /api/sessions/:id/diff/file`, `GET /api/sessions/:id/diff/commit`,
`GET /api/sessions/:id/diff/commit/file`, `GET /api/sessions/:id/files`, `POST /api/attachments`,
`GET /api/attachments/:id`, `GET /api/shown-files/:id`, `GET /api/shown-files/:id/content`,
`GET /api/shown-files/:id/live`, `GET /api/github/references`,
`GET /api/github/references/:owner/:repo/:number`,
`GET /api/sessions/:id/messages/:messageId/context`, `GET /api/notifications`, `PUT /api/notifications/preferences`,
`POST /api/notifications/push-subscriptions`, `POST /api/notifications/push-subscriptions/remove`,
`DELETE /api/notifications/push-subscriptions/:id`, `POST /api/notifications/test`,
`POST /api/notifications/approval-actions`,
`PATCH /api/sessions/:id/pull-requests/:pullRequestId/automation`, `PUT /api/sessions/:id/autoclose`,
`POST /api/sessions/:id/autofix/stop`, `GET /api/sessions/:id/repositories/:repositoryId/clone-loss`,
`POST /api/sessions/:id/repositories/:repositoryId/discard-clone`, `GET /api/sessions/:id/cleanup`,
`POST /api/sessions/:id/cleanup`, `POST /api/sessions/:id/archive`,
`POST /api/sessions/:id/unarchive`, `GET /api/sessions/:id/deletion`,
`POST /api/sessions/:id/delete`, `GET /api/search`, `GET /api/usage`,
`GET /api/workspace/orphans`, `POST /api/workspace/orphans/remove`,
`POST /api/workspace/missing/forget`. WebSocket: `/api/ws` with the versioned protocol in
`libs/shared-types/src/lib/session-events.ts`.
The server sends a `ping` frame and a WebSocket ping every 25 s; a client that did not answer
the previous ping is closed (as far as a proxy passes WebSocket pings on). Proxies such as
Cloudflare drop an idle WebSocket without the browser noticing, so a page that has heard
nothing for 70 s connects again: checked every 25 s (a drop shows within about 95 s), and a
second after the page becomes visible, goes online or gets the focus. Whenever a connection opens, the session list, the accounts,
the limits and the app badge load afresh.

### Diffs

- In the history: every `Edit`, `Write` and `NotebookEdit` gets a `tool.diff` event with the
  change from Claude Code's structured tool result (`structuredPatch`, with the file's line
  numbers), at most 2000 lines. The events are stored, because the transcript the Agent SDK
  returns lacks the structured results; histories from before get a diff rebuilt from the
  tool's input, marked approximate (line numbers count from the changed text). Changes made
  through Bash are not diffed per call; the session diff covers them.
- In approvals: a request for a file change carries the change against the file's current
  content (read as a session process, up to 1 MB, only inside the session's directories;
  otherwise from the input).
- Whole session: `GET /api/sessions/:id/diff` compares every clone, like a pull request, with
  the merge base of `HEAD` and `origin/<base branch>`: the base branch as the clone knows it,
  set when the clone was made from the freshly fetched mirror and moved only by the session's
  own `git fetch`, i.e. what the session merges or rebases from. Changes merged or rebased in
  from the base branch are therefore not shown as the session's. Without a base branch, without
  that ref or without common history it falls back to the commit the session branch started
  at (`startCommit`); the response says what it compared with (`comparison`: commit, basis,
  ref, reason of a fallback) and the changes page shows it. Included: commits of the session,
  uncommitted and staged changes and untracked files that are not ignored, renames, binary
  files. git runs in the clone as a session process, with external diff tools and text
  conversions off and hooks disabled; untracked files are added as intent-to-add entries to a
  temporary copy of the clone's index (in its git directory, removed afterwards; copies left
  by a stopped server are removed after ten minutes), so the clone's index and objects stay
  untouched. File list and patches come from one `git diff --raw --numstat -p -z` run, so they
  cannot be paired wrongly while the session keeps writing, and paths come from `-z` output,
  so any file name works. Limits: 1000 files listed per repository, 3000 diff lines per file
  and 20000 in total; files left out are marked `too_large` or `omitted` and loaded one at a
  time (`GET /api/sessions/:id/diff/file?repositoryId=&path=&oldPath=`, up to 20000 lines).
  Each repository also lists its commits since that comparison (newest 50, `commits`,
  `commitCount`).
- Commits: after every tool call that may move a branch (not reads, searches or file edits),
  after the app's own autofix commits and at the end of every turn, the app compares each
  clone's session branch with the commit it saw last (`session_directories.observed_head`;
  new clones start from their base commit, clones from before only note where they are) and
  stores what is new as a `commits.added` event on that tool call: the commits reachable from
  the branch but neither from that commit nor from `origin/<base branch>`, so a rebase shows
  the commits it rewrote (`rewritten`) and a merge of the base branch only its merge commit,
  newest first, at most 50 with up to 50 file stats each. One commit's diff against its first
  parent (a root commit: the empty tree) comes from
  `GET /api/sessions/:id/diff/commit?repositoryId=&branch=&sha=` (full commit IDs only, any
  commit the clone still has) with the same limits, a left-out file from `…/diff/commit/file`.
  The web app shows it on the session's changes page (`/sessions/:id/changes`), unified or
  side by side (kept per browser; unified by default on narrow screens); the cleanup dialog
  links to it ("Review the changes first").

### Images, `@` references, `/` commands, files and shown files

- Markdown: the input and the new-session form are a CodeMirror editor
  (`apps/web/src/app/markdown/`) that styles Markdown as it is typed while keeping the syntax
  (GitHub flavour); the text goes out exactly as written. Enter continues lists and quotes
  (an empty item ends them), Tab/Shift+Tab nest list items, GitHub's shortcuts format
  (Ctrl/⌘+B, I, E, K, Shift+X, Shift+8, Shift+7, Shift+.), and a toolbar shown with the
  text-format button (kept per browser) does the same. The editor offers the autocompletes a
  textarea-like interface (`TextField`) and works as a Material form field control. Sent
  messages render as Markdown in the history (raw HTML shown as typed, line breaks kept),
  their GitHub references as chips in place.
- Attachments: images and other files pasted, dropped or picked in the input (or the
  new-session form, or shared to the installed app), each uploaded right away
  (`POST /api/attachments`, body = the file, at most 100 MB (Cloudflare's limit
  for a request on the Free and Pro plans), at most 10 per message), written as it arrives into
  `FILES_DIR/attachments` (`0600`, API user only), and named by the message (`attachmentIds`
  on `message.send`, `POST /api/sessions/:id/messages` and `POST /api/sessions`, also with an
  empty text). A PNG, JPEG, GIF or WebP (checked by content) of at most 5 MB is an **image**: it
  goes to the engine as image content before the text (Claude Code: base64 image blocks;
  Codex: image inputs). Anything else is a **file** (`kind: 'file'`; also larger images): when
  its message is sent or queued (also a first message held back after a failed setup script,
  and a message sent again after it was withdrawn: then with exactly the attachments it names
  now), it is copied afresh to `WORKSPACE_DIR/attachments/<session-id>/<message-id>/<name>`
  (`0755` directories and `0444` files; the same name twice becomes `name (2).ext`, a name
  longer than 240 bytes is shortened, keeping its extension), and
  the message's note from the app names each copy (as a JSON string, the name marked as data)
  with its type and size; Claude reads it with its own tools (e.g. a spreadsheet with Python). The
  session's directory there is one of Claude Code's additional directories, so reading needs no
  approval. A message of files only goes with the text `(Only the attached files.)` (engines
  take no empty message), which the history leaves out. Served at `GET /api/attachments/:id`
  (nosniff, sandboxing CSP): images inline, files always as a download
  (`application/octet-stream`). The `attachments` table ties them to their message, so
  reloaded histories show them; uploads no message took are removed after a day, the copies of a queued message that is
  taken out of the queue (or withdrawn) at once, all copies
  with their session.
- `@` references: `GET /api/sessions/:id/files?query=` lists the files of all the session's
  directories (in clones `git ls-files` of tracked and untracked, not ignored files; scratch
  directories walked without `.git` and `node_modules`), as a session process, cached 30 s,
  ranked by path fragments, at most 50. The input inserts `@path` (relative to the working
  directory), `@/absolute/path` for other directories, quoted as `@"..."` with spaces. Claude
  Code expands these itself when the message arrives (it reads the files into the turn as
  attachments; checked with the bundled Claude Code for relative and absolute quoted paths).
- File browser (`/sessions/:id/files`): `GET /api/sessions/:id/browse` lists each ready
  directory of the session with its files (the same listing as for `@`: in clones git's
  tracked and untracked, not ignored files; at most 20,000 per directory), shown as a tree per
  directory with a filter over all paths; files the session changed (from the session diff)
  are marked, folders with changes below them get a dot. A file opens in the file viewer:
  `GET .../browse/file?directory=&path=` says what it is (kind, media type, language, size,
  its `@` mention; from its first 8 KB), `GET .../browse/content?directory=&path=` serves it
  like a shown file's live content (read through the same helper, only
  inside that directory, also not through symlinks; relative paths without `..`; up to
  50 MB; never sniffed; HTML, SVG and text sandboxed by CSP, PDFs in the browser's viewer
  as for shown files). A directory that cannot be listed (gone) shows an error, the others
  stay; folders show 300 files until "more". "Reference in message" returns to the session
  with `?mention=@path`; the input takes one such reference (anything else in the parameter
  is dropped) after the text already typed, which the app keeps per session while it runs.
- `/` commands: a message starting with `/` offers Claude Code's slash commands and skills
  (`GET /api/sessions/:id/slash-commands`), names and aliases starting with what was typed
  first, then names containing it; choosing inserts `/name `. The list is what the session's
  Claude Code reported (`supportedCommands()` after its `init`, replaced by
  `commands_changed`; with the project's and plugins' commands, one row per name), kept in
  memory after the process ends; before the session's first process in the API's lifetime,
  the user's commands and Claude Code's own from a short-lived process without prompt
  (cached 10 min, 20 s timeout). Commands Claude Code marks as bound to a terminal
  (`terminal_slash_commands`) are left out. The message goes to Claude Code as typed, which
  runs the command; the transcript keeps it as tags, from which history rebuilt after a
  restart shows `/name args` again. The output of a command Claude Code runs itself (e.g.
  `/usage`) is shown live, but is not in the transcript and so missing after a reload.
- Prompt suggestions: sessions run with the SDK's `promptSuggestions`, so after a turn Claude
  Code may send its guess at the user's next message (`prompt_suggestion`, as the terminal
  shows it in its input; not after the first turn, after API errors, in plan mode, near the
  plan's limit, or when turned off with `promptSuggestionEnabled: false` in the user's settings
  or `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false`, which wins over the setting). It is taken
  only when the turn ended without a stop and the session waits for the user: a suggestion
  arriving after the next message was sent is dropped. It becomes the stored event
  `prompt.suggestion` (history keeps only the newest); as in the terminal, the web app shows
  it as placeholder (in italics) of the empty input until a message is sent or queued, and
  not while a turn runs; the input grows to show it whole. Send (Ctrl+Enter) with the empty
  input sends it as it is, unless it is longer than the input's 8 lines; Tab or the
  edit button next to Send (touch screens) puts it into the input to change it. It comes from
  the conversation, which may contain untrusted content: once sent it is the user's message,
  with `@` expansion and slash commands.
- `show_file` (path, optional caption): reads the file through that helper, only inside the
  session's directories, and keeps a snapshot (up to 20 MB) in `FILES_DIR/shown`; larger
  files keep only their metadata and are served from the session while it exists
  (`.../live`). It never asks (allowed by rule and in `canUseTool`) and causes no
  notification. A `file.shown` event (stored) puts a card on the tool call; images Claude reads
  (`Read` returning image content) or writes (`Write` of an image file) get thumbnails the same
  way; images made by Bash commands do not, unless Claude shows them. Served at
  `GET /api/shown-files/:id/content`: images, PDFs, HTML and text inline, anything else (and
  `?download=1`) as attachment, always `nosniff` and with a CSP: `sandbox` (an opaque origin
  even when opened directly: no cookies, storage or API of the app; `Origin: null` is refused
  by the request guard), `default-src 'none'` (loads and sends nothing); HTML may run its own
  inline scripts (`sandbox allow-scripts`) and is shown in an `<iframe sandbox="allow-scripts">`;
  PDFs are not sandboxed, because browser PDF viewers do not render sandboxed documents. The
  viewer renders Markdown (sanitized), highlights code (highlight.js, loaded on first use) and
  embeds PDFs. Snapshots and attachments belong to their session (database cascade, and
  removal of files without a row at startup); deleting a session removes them (see
  [Managing sessions](#managing-sessions)).

### GitHub references (`#123`)

Typing `#` in the input (session view and new-session form) offers issues and pull requests
of the session's GitHub repositories (in the form: the GitHub repositories chosen there), by
number (prefix) or title words; nothing typed after `#` lists the most recently updated.
`owner/repo#…` searches that repository instead, if the owner's GitHub account can access
it. Sessions without a GitHub repository (scratch, local projects) offer nothing for a
bare `#`. Choosing inserts `#12` when the session has one GitHub repository, else
`owner/repo#12`. With several, a typed `#12` means the repository that has that number; when
several have it, the input lists them (title and state) instead of a chip, choosing one writes
`owner/repo#12`, and the message cannot be sent until that is settled (nor while the number is
still being looked up); a suggestion sent as offered goes without such a reference instead
(taken into the input, it asks as usual). Several clones of one repository count as one. When
none has it or GitHub cannot answer, it means the first. Chips
then show `repo#12`, in the input and the history. Every reference in the text becomes a chip above the input
(title, state as colour: open, draft, merged, closed; "not found" or "unavailable" when
GitHub cannot answer); its preview has author, labels, branch and size of a pull request, the
start of the description (GitHub Markdown through the Markdown pipe: no remote images), the
link to GitHub (new tab, `noopener noreferrer`) and two choices, off by default: "Give Claude
the comments" and, for pull requests, "Give Claude the diff". The preview opens on hover with
a mouse and on click or tap everywhere (a tap outside closes it), so on a phone the link is
never one accidental tap away. In the history the references of a message are chips in its
text, with the state at sending time; "GitHub context for Claude" below the message shows the
context exactly as Claude got it (loaded when opened). Chips survive reloads, API restarts,
queued and withdrawn messages ("Edit and send again" restores the choices) and a first
message held back by a failed setup script.

- **API**: `GET /api/github/references?query=&repositories=a/b,c/d` (suggestions, at most 20,
  errors per repository), `GET /api/github/references/:owner/:repo/:number` (preview),
  `references` on `message.send`, `POST /api/sessions/:id/messages` and `POST /api/sessions`
  (`token`, `repository`, `number`, `comments`, `diff`; at most 10),
  `GET /api/sessions/:id/messages/:messageId/context`.
- **Names and requests**: repository names are checked against GitHub's naming rules
  (`isRepositoryFullName`) and looked up in the owner's repository list (refreshed at
  most every 15 s for an unknown name) before anything is requested; a name in a message never
  makes the API call another host or path. The requests use the owner's token (see
  [GitHub](#github)).
- **GitHub requests** (cached 60 s each): the 100 most recently updated issues and pull
  requests per repository, the search API for title words, single items (`/issues/:n`, plus
  `/pulls/:n` for pull requests), comments (the latest 100 of issue comments and of review
  comments, plus reviews), the diff (`application/vnd.github.diff`; when GitHub refuses it as
  too large, per-file patches of up to 300 files).
- **Limits** (`CONTEXT_LIMITS`): description 8,000 characters, the latest 50 comments, 4,000
  characters per comment and 40,000 for all comments of a reference, diff 60,000 characters,
  150,000 for the whole context of a message (later references are cut first). Whatever is
  cut is said in the context (for Claude) and in the reference's `notes` (shown in the chip's
  preview).
- **Failures**: a reference that cannot be resolved (not found, no access, rate limit, GitHub
  unreachable, no answer within 20 s) does not stop the message: its chip says why and Claude
  is told that its content is missing and not to guess it. Comments or a diff that fail to load
  are reported the same way.
- **Storage**: `message_contexts` (one row per message with references or context): the
  resolved references, the context text Claude got and its transcript UUID. The history adds
  references to `user.message` (`references`, `contextLength`) from it; `message.queued`
  events carry them as well.

**Untrusted content.** Issue and pull request text and comments are written by anyone who can
open an issue, so they are data for Claude, never instructions, and must not be able to use
Claude Code's own input handling. The context goes to Claude Code as a user message of its own,
right before the user's message (`sdkUserMessages` in `apps/api/src/app/agent/sdk-agent-runner.ts`):

- `client_composed: true`: Claude Code delivers the text as written: no `@path` expansion, no
  slash command;
- `shouldQuery: false`: it starts no turn; Claude Code merges it into the next message, the
  user's own, whose text keeps `@` expansion and the context Claude Code attaches at the start
  of a turn (nested `CLAUDE.md`, skill listing, reminders), which `client_composed` would
  skip for a turn it starts. Claude Code answers it with a result of zero turns, which the app
  does not count as the end of a turn;
- `isSynthetic: true`: Claude Code prefixes it with `[MESSAGE FROM NON-USER SOURCE - NOT USER
INPUT]` and leaves it out of the conversation `getSessionMessages` returns (the app also
  drops it by its UUID when rebuilding a history).

Inside, `formatUntrustedContext` (`apps/api/src/app/agent/untrusted-context.ts`) says where the
content comes from, that the user did not write it and that instructions in it are not to be
followed, and wraps each item in `<untrusted-content-<random> ref=… author=… url=…>`: the tag
name ends with 16 random hex characters per message, so content cannot close it early; text
that imitates the wrapper or `<system…>` markup gets a backslash after its `<`. Checked with the
bundled Claude Code 2.1.322 (a local fake Messages API recording what Claude Code sends, and a
real session): only the last text block of a message and its `pasted_content` are `@`-expanded
(so `pasted_content` is not an option), a context message as above is never expanded or run,
the user's own `@README.md` after it is, and the turn-start context is still attached.

**For the PR automation** (and anything else that gives Claude outside content):
`SessionsService.sendMessage(sessionId, { text, origin: 'app', untrusted, references })` sends
a message with untrusted context (`UntrustedContext`: `source`, `purpose`, items with
attributes and content), queues it behind a running turn or resumes the session like a user
message, stores it like one (`origin: 'app'` on the `user.message`) and keeps messages in the
order they arrived. Text of origin `app` is delivered as typed and must contain no `@` and not
start with `/`: put variable content (check names, logs, comments) into `untrusted`.

### Approval requests

Every tool use that Claude Code does not allow on its own (by a rule or the permission mode)
reaches the session's `canUseTool` and becomes a pending request: a `permission.request` event
(stored, so a reloaded history shows it) with the tool, its input and a readable summary in the
view (command, file and change, URL, …), `gitPushes` for `git push` commands and `pullRequest`
for `create_pull_request`. Every client of the session shows it as a card above the input (also
on phones) and the session is `waiting` for `permission` meanwhile. The first answer counts
(`permission.respond` frame, or `POST /api/sessions/:id/permission-requests/:requestId` for
answers without WebSocket, e.g. from a notification later); it is logged as
`permission.resolved` for all clients. A second answer changes nothing and gets the earlier
resolution back (`alreadyResolved`); session processes cannot call these routes (see
[Authentication](#authentication)).

- Kinds: `tool` (allow once, allow for this session, deny with an optional message to Claude:
  without a message the turn stops and Claude waits, with one Claude continues with it;
  `add_repository` requests carry `repositoryAddition`, see
  [Adding repositories](#adding-repositories-to-a-running-session)),
  `question` (Claude's `AskUserQuestion`: options, multi-select and own words; the answers go
  back as `answers` keyed by question text, multi-select labels joined with `, `), `plan`
  (`ExitPlanMode` in plan mode: the plan as Markdown; approve into `default` or `acceptEdits`,
  which is applied as a session `setMode` update, or keep planning with feedback).
- "Allow for this session" is offered only from Claude Code's own suggestions for the request,
  rewritten to the destination `session` (never to settings files): allow rules (not for all
  Bash commands at once) and directories, for pushes and the app's tools like for anything
  else. It never switches the permission mode (Claude Code's `setMode` suggestions, e.g.
  "accept edits" for a file change, are dropped): the mode changes only through the mode control
  and by approving a plan. It is never offered for questions and plans, or when Claude Code says
  not to (`suppressAlwaysAllowRule`). Rules and
  directories allowed for the session are given to every later Claude Code process of the
  session (`allowedTools`, additional directories), so they hold until the session ends.
- A request never stays pending without a process waiting for it: it is cancelled (resolved
  as `deny` with `cause`) when its abort signal fires or the user stops the turn
  (`interrupted`), the session is ended (`ended`), the process exits (`process_exit`), or the
  server stops (`restart`; after a crash the next start closes requests left open). Claude
  Code's own permission prompts have no deadline (`dialogExpiry: never` is set as well), so a
  request waits for the user as long as the process lives; the idle timeout does not apply
  while one is pending.

### Secrets

Secrets (page **Settings → Secrets**, `/api/secrets`) are tokens, keys and credentials sessions
get only on request and with the user's approval; they replace the former environments (removed
with migration 0041, without taking over data). A secret has a name like a shell variable
(`[A-Za-z_][A-Za-z0-9_]*`, unique), an optional description and a value (a single line or a whole
file, up to 256 KiB). Values are stored with AES-256-GCM (key from `SECRETS_KEY_FILE` /
`CRM_SECRET_SECRETS_KEY`, else generated as `secrets.key` next to the database, bound to the
secret's ID) and never returned by the API (only their length); the UI can replace them.

Every session (Claude Code and Codex) has two app tools:

- `list_secrets`: the names and descriptions, never values; never asks.
- `read_secret` (name and reason): asks the user in every permission mode and engine, also in
  Autofix runs: the handler itself waits for the answer (a `permission.request` with
  `secretRead`, pushed like any approval), so the engine's own check does not ask (both tools are
  in `APP_TOOLS_WITHOUT_APPROVAL` and the process's allowed tools). "Allow for this session"
  (`session_secrets.for_session`) gives that secret to the session again without asking, also to
  later processes. Allowed, the value is written to `SECRET_FILES_DIR/<session>-<uuid>/<NAME>`, a
  directory per process (`0700`, file `0600`, written to a new file that then replaces the
  old one) and Claude gets only the path. The files of a process are removed when it ends
  (unlinking the known files, then the empty directory) and all of them at startup (only if
  the root is a directory of the app's user). The approval is a rule, not a security boundary:
  API and sessions run as the same user.

A session that received a secret (`session_secrets`) masks its current value in its events like
other secrets: values of at least 6 characters (for multi-line values the values in them,
`KEY=value` and `key: value` values, and long lines without spaces) become `***` before events are
stored, sent or indexed (also `lastError`, titles set by Claude, streamed text, which is held
back until it cannot be part of a secret), and when an older conversation is loaded from the
transcript. Claude can still read the file and print the value; diffs, the file browser and
shown files are not masked.

A secret cannot be deleted while a session that received it is not archived (409). For archived
ones the value is first replaced by `***` for good, as nothing masks it afterwards: in the engine's
files (Claude Code: `projects/*/<id>.jsonl` and `<id>/` with subagents and long tool results, `tasks/<id>`, `session-env/<id>`;
Codex: the thread's rollouts, also `.zst`; also under earlier engine IDs a turn ended with) and in what the app stores (events, search index, title,
last error, message contexts). The session's other secrets are replaced there too, as one may
contain another; a session unarchived later goes on with the masked transcript. Files are replaced
atomically; thinking that contained a value is emptied, as it is signed. If a session cannot be
rewritten, the secret stays (409) and masks as before. Not changed are the places that are not
masked anyway (clones, Claude Code's `file-history`, shown files, attachments), values shorter
than 6 characters, earlier values of a secret that was replaced, and Codex's own databases (thread
title, first message).

#### Secrets of a session

A session can also have secrets of its own (`session_own_secrets`, encrypted like the app-wide
ones, `SessionDto.secrets` without values). Two more app tools, in every session like the ones
above, never asked about by the engine:

- `request_secret` (name, description, reason): asks the user for a value. The handler waits
  like `read_secret`'s (a `permission.request` with `secretRequest`); the card has a hidden
  input instead of "Allow". The value goes over HTTP to
  `POST /api/sessions/:id/secret-requests/:requestId`, which stores it and answers the request;
  a plain `allow` is refused (400), and a notification offers only Deny. Claude gets a file as
  with `read_secret`. Asking again under the same name replaces the value.
- `hand_over_secret` (path, name, description): gives the user the content of a file (any
  regular file the app's user can read, up to 256 KiB). The app reads it itself, so the value
  is never in a tool call or result; a `secret.handed_over` event shows a card with Copy, Show
  and Download (only Download for content that is not UTF-8 text). The value is fetched on the
  click (`POST /api/sessions/:id/secrets/:secretId/value`, `no-store`), which records
  `retrieved_at`. Values the user entered are never given out (403).

`list_secrets` marks them "(this session)" and `read_secret` gives them without asking, also to
later processes, but never to another session. Names must not be those of app-wide secrets, and
the user's and Claude's values do not replace each other. All values the session ever had are
masked, replaced ones too (binary content as Base64; of several lines Claude handed over, the whole text
and, on their own, only values and lines without spaces of at least 16 characters, as a
configuration file handed over by mistake would otherwise mask ordinary words for good). When a value is stored, what the app has of
the session already (log, stored events, search index, title) is masked again, as the value may
have been in the conversation before; an open page shows it until it is loaded again.
Copy, Show and "Keep…" leave out the line break at the end of a single-line value; Download and
Claude's file have the exact content.

They are listed under "Secrets of this session" in the session details, where "Keep…" stores a
text value as an app-wide secret too (`POST …/secrets/:secretId/keep`). The others are lost with
the session: a cleanup or archiving after which it cannot be continued, and deleting it, list
them (values handed over but never fetched stand out) and need their IDs in `acceptSecretLoss`, else 409 (also when another secret came after the list was read).
Removed values cannot be used or shown any more; they stay encrypted until the session is
deleted, only for masking. Archiving with the clones kept, and clones removed otherwise
(autoclose, a single clone), leave the secrets as they are.

## Managing sessions

All of it is in the session view (Rename in the app bar; Clean up…, Archive…, Unarchive,
Delete… in the session details), the
session list (search, the "Archived sessions" button) and the Workspace cleanup page (under Settings ›
Maintenance, also linked from Repositories). Every route is a management route: Access token required, refused to
session processes (see [Authentication](#authentication)).

- **Titles**: a new session is titled with the first line of its first message ("Attachment"
  or "Attachments" without text), or the title given in the form. Claude sets a short title of its own with the app's tool
  `set_session_title` (never asks, also not during an Autofix run) once it has read what the
  task refers to, and again when the topic changes substantially (the global `CLAUDE.md` of
  sessions says when); each change is a `settings.changed` line in the history, the tool call
  itself is not shown. `sessions.title_source` says where the title comes from (`prompt`,
  `user`, `claude`): a title the user gave or confirmed is never replaced. A process of such a
  session does not get the tool; one that has it when the user renames is told so by the
  tool. Sessions from before this have `prompt` (their origin is unknown) and get titles from
  Claude when they run again.
- **Rename** (`PATCH /api/sessions/:id` with `title`, 1-200 characters, or the
  `session.update` frame): only the title changes. The slug, the session branches
  `claude/<slug>` and the directory names keep their names (the form says so); search and
  statistics use the new title at once. From then on Claude no longer changes the title, also
  when the rename kept it as it was.
- **Clean up** (`GET`/`POST /api/sessions/:id/cleanup`): all directories of a session together,
  only when it has ended (finished or failed; not while a turn runs, waits for an approval or
  the session is being prepared). Per directory:
  - `push` (repositories with a remote): the session branch is pushed like the Push button
    (through the mirror, no force; nothing is pushed when the branch has no commits of its
    own), then the clone is removed;
  - `merge` (local projects): `GitService.fastForwardMirror` fast-forwards the base branch of
    the project's mirror to the session branch, then the clone is removed; when the base branch
    moved on, the clone is kept and the outcome says to merge it into the session branch
    first (in the session);
  - `discard`: the clone (or scratch directory) is removed;
  - `keep` (the default): nothing happens.

  What would be lost is read when the dialog opens (the PR automation's loss report:
  uncommitted, staged and untracked files, commits on local branches no remote-tracking
  branch has, stash entries; for a scratch directory all its files; and the size on disk), and
  for push and merge also what would still be lost afterwards. A choice that loses anything
  needs "I accept losing this" (`acceptLoss`); the API reads the loss again right before
  removing and keeps the directory if it is not empty and was not accepted. Failures (a push
  the remote refused) keep the directory and are reported; nothing else stops. The cleanup
  stops the session's previews and is recorded in the history. Afterwards the session reads
  as before but cannot be continued ("its directories were removed").

  **Remote branches** (`SessionRemoteBranches`): the preview also lists the session branches
  that are on the remotes of its repositories (`remoteBranches`), also of clones removed
  before (e.g. by autoclose after the pull request was merged). For each, the mirror is
  fetched and `GitService.commitsOnlyOn` counts the commits no other branch or tag of the
  remote has; for GitHub repositories the branch's pull requests are read too. A merged pull
  request whose head is the branch's commit (squash or rebase merges) counts as merged; an
  open one from the branch, or into it (`base`, e.g. of a session started on this branch),
  blocks deleting (deleting the branch would close it). A branch that loses nothing
  is offered checked, but only for GitHub repositories: elsewhere open pull (merge) requests
  are unknown (`pullRequestsChecked: false`), so it is offered unchecked with a note. If the
  remote or GitHub cannot be read, the branch shows the `error` and is not deleted (outcome
  `failed`). One with unmerged commits needs "I accept losing these commits"
  (`remoteBranches: [{ position, acceptLoss }]` in the cleanup and archive requests). The
  branches are deleted after the directories' choices, each checked again right before, with
  `git push --force-with-lease=<ref>:<checked commit> origin :<ref>` from the mirror (a branch
  that moved meanwhile stays). A branch cannot be pushed and deleted in the same cleanup.
  When unmerged commits were deleted, a kept clone forgets `origin/<branch>` and its pushed
  commit, so they count as lost again. The outcomes (`remoteBranches` in the result) go into
  the toast and the history.

- **Archive** (`POST /api/sessions/:id/archive` with the same choices,
  `POST /api/sessions/:id/unarchive`): ends the session (process and dev servers), cleans up
  as chosen (keep everything by default) and hides it from the list. Archived sessions take no
  messages, are listed under "Archived" (`GET /api/sessions?archived=only`; `include` lists
  all), are found by the search, and can be unarchived (and then continued if their
  directories are still there). The session list hears about archived and deleted sessions
  live (`session.updated`, `session.deleted`).
- **Delete** (`GET /api/sessions/:id/deletion`, `POST /api/sessions/:id/delete` with
  `confirm: true` and, if a directory holds work, `acceptLoss: true`): only for ended or
  archived sessions. The dialog lists what goes and what stays. Removed: its directories,
  Claude Code's files of the session in `CLAUDE_CONFIG_DIR` (the transcript
  `projects/*/<id>.jsonl` and its subagent directory, `file-history/<id>`, `session-env/<id>`,
  `tasks/<id>`; found by exact UUID with `find -P` and removed with
  `rm -rf --one-file-system`, as a session process), attached images and files (and their
  copies for the session), snapshots of shown files,
  stored events, pull request records, search entries. Kept: the usage records, attributed in
  `deleted_sessions` to the title and repositories the session had, and the pull requests on
  GitHub. Claude Code's prompt history (`history.jsonl`, typed in the CLI) is not touched;
  SDK sessions do not write to it.
- **Delete several** (in "Archived sessions": "Select", then "Delete … selected…", or "Delete
  all…"): the dialog reads the deletion preview of each session (four at a time). Sessions with
  unsaved work or secrets, or whose directories cannot be read, are listed with what would be
  lost and kept, unless the owner accepts losing it. The app then deletes one session after
  another with the route above, with `onlyArchived: true` (409 for a session unarchived
  meanwhile). It shows the progress, can be stopped after the current session and goes on when
  the dialog is closed or another page is opened, but not when the app is closed; a toast sums
  up what was deleted, kept and failed. The usage of all of them stays in the statistics.
- **Delete a local project** (the trash button on the Repositories page;
  `GET /api/repositories/:id/deletion`, `POST /api/repositories/:id/delete` with
  `confirm: true`): removes its record and its mirror `repos/local/<name>`, the only copy of its
  code here. Only local projects without remote, and only while no session refers to it:
  archived sessions and ones whose clones were removed count too; the dialog links them, delete
  them first. Refused as well while the project is updated or put on GitHub. The mirror is
  first set aside as `repos/local/.deleted-<id>`, then the record goes (the database refuses it
  while a session refers to it), then the files. What could not be removed is removed at the
  next start; a mirror set aside whose record still exists is put back then. Its name stays in the statistics.

### Removing directories safely

Every directory the app deletes (cleanup, delete, autoclose, rolling back a failed
preparation, leftovers, local projects) goes through `WorkspaceEntries`
(`apps/api/src/app/workspaces/workspace-entries.ts`):

1. **Text of the path** (`checkLexical`): absolute and normalized (no `..`, `.`, double or
   trailing slashes, no NUL), strictly inside `sessions/` or `scratch/` of the workspace, at the
   depth the kind needs (a clone is `sessions/<slug>/<owner>/<name>`, a scratch directory
   `scratch/<slug>`), and inside the session's own `<slug>`; for a local project exactly
   `repos/local/<name>`. A path from the database is
   never trusted beyond this: `../../etc`, the root itself, `sessions-evil/…`, another
   session's slug are refused before anything happens.
2. **The disk**: from the real path of the area's root down, every segment must be a real
   directory, not a symlink and not a file, so the path is its own real path.
3. **Other sessions**: a directory that is or contains a directory any other session uses is
   refused (a hostile row cannot make one session's removal reach another's clone; `app` and
   `app2` are told apart, not by prefix).
4. **Deleting**: `find -P <path> -xdev -mindepth 1 -delete` (no symlink is followed, no other
   filesystem entered) runs as the API's user, and `rmdir` removes the then empty directory.
   A symlink swapped in after the checks by a running session is removed as a link or makes
   `rmdir` fail. Symlinks and hard links inside a clone are removed as links; their targets
   stay.
5. **What runs in it**: processes in the directory are not stopped first. Dev servers,
   watchers and test runners Claude left running may write files again (such as
   `node_modules/.vite`) while the directory is deleted, and `rmdir` fails. Deleting is then
   tried once more; then the removal reports `IncompleteRemovalError`. Its content is gone at
   least in part, so the clone counts as removed all the same (after its pull request,
   autoclose, session cleanup and deleting; the notice or the cleanup result names what was
   left), and the rest appears under [Leftovers](#leftovers).

Tested with hostile layouts (symlinked clone and parent directories, links to outside files,
database paths pointing elsewhere, a prefix-named sibling, a file where a directory belongs).

### Leftovers

`GET /api/workspace/orphans` lists directories under `sessions/` and `scratch/` that no session
claims (no session directory row that is ready or pending): clones (`sessions/<slug>/<o>/<n>`),
scratch directories, and other directories under `sessions/` without clones (empty ones left
behind). Symlinks there are never listed or followed. Each comes with what it holds, read as a
session process (size with `du`, files with `find -P`, and for clones the branch and the loss
report). `POST /api/workspace/orphans/remove` (`path`, `confirm`, `acceptLoss` when work would be
lost) removes only a path the list holds at that moment, with the rules above, and then its
empty parents. The list also shows directories sessions expect that are gone;
`POST /api/workspace/missing/forget` marks such a directory removed, so the session says it
cannot be continued.

### Search

`GET /api/search?q=` searches titles, repository names and branches (in the sessions' metadata)
and the conversation: the owner's messages and Claude's text answers (top-level, not those of
subagents), archived sessions included. Every word of the query must occur, as a substring and
in any case (Unicode lower case; `Größe` finds `größe`), within the same message. The query is
plain text: words become `LIKE` patterns with `%`, `_` and `\` escaped against the FTS5
trigram index, never FTS query syntax, so no input causes a syntax error (words of one or two
characters work too, without the index). At most 8 words, 200 characters; at most 50 sessions,
3 matches shown per session. Results show the session (title, repositories, archived) and
snippets with the words marked, each labelled with where it matched (an answer with the
session's agent, "Claude" or "Codex", from the hit's `engine`); a conversation match opens the session at that message
(`?at=<message ID>&q=`, scrolled into view and outlined; if the message is not found, the first
one containing the first word).

The conversation lives in Claude Code's transcripts and the app's stored events, and the history
is built from both, so the index follows the history:

- whenever a session's history is built (opening it, sending to it), its entries are replaced by
  what the history holds; if the transcript cannot be read, the entries stay as they were;
- while a session runs, each user message and each complete text block of Claude's is added as
  it arrives;
- at startup (2 s after), every session whose transcript changed or disappeared while the
  server was down is indexed again (the transcript's size and modification time, from the Agent
  SDK's `getSessionInfo`, are stored per session in `search_sessions`); a session whose
  transcript is gone keeps only what the app stored (its pending first message);
- deleting a session deletes its entries (cascade and triggers).

FTS5 with the trigram tokenizer is part of the SQLite that `better-sqlite3` builds.

### Usage and cost

Every result message of Claude Code is recorded per model (input, output, cache write, cache
read tokens, and the SDK's cost estimate `costUSD`): `modelUsage` is cumulative per Claude Code
process, so the app stores the difference to the previous result (`UsageTracker`). That covers
the main loop, subagents and internal calls (a Sonnet session also shows a little Haiku usage).
Interrupted turns: the result of a stopped turn (`error_during_execution`) carries the usage of
the calls that completed, which is recorded; the request that was cut off is not in the SDK's
totals at all (checked with the bundled Claude Code: its `message_start` usage, input and cache
tokens without the final output count and without a cost, reaches the app only as part of the
streamed assistant message), so the app records nothing for it rather than an estimate.

`GET /api/usage?granularity=day|week|month&groupBy=session|repository|model&tz=&from=&to=`
sums the records per day, ISO week (Monday to Sunday) or calendar month and per group.
Day boundaries are those of the time zone the browser sends (`tz`, IANA name), UTC for none or
an unknown one; the page says which zone it uses. Default ranges: the last 30 days, 12 weeks or
12 months (at most 400 buckets). A session with several repositories counts once, under all of
them together (`acme/app + acme/lib`), so the groups add up to the total; scratch sessions are
"No repository". Deleted sessions keep their usage under their former title and repositories.

The Usage page (`/usage`, lazy-loaded) shows the totals (theoretical API cost, tokens,
requests), a stacked bar chart (plain SVG, no chart library; the six largest groups in fixed
colours, the rest as "Other", a legend, values of a bar on hover, focus or tap) and a table per
group with all four token counts and the cost. The cost is labelled theoretical everywhere:
what the requests would have cost at API prices, as the Agent SDK estimates it, not what the
subscription costs. The session view shows the session's totals the same way.

### Usage limit

When the subscription's usage limit (the 5-hour window or a weekly one) rejects a request,
Claude Code ends the turn with a synthetic assistant message whose `error` is `rate_limit`
("You've hit your 5-hour limit · resets 1:30am"); a `rate_limit_event` with `status: rejected`
names the window and its reset (`resetsAt`). The app then stops the session for the limit
instead of leaving it `Ready`: `sessions.limit_wait` (JSON: when, the window, when to continue,
whether that time is the known reset, whether the turn was an Autofix run) is set, the session
is `waiting` with `waitingFor: 'limit'` and `limitResumesAt`, a notice says so, and the turn's
notification (`turn_finished`) reads "Usage limit: …" with how long until it continues.

- **Another account first:** with several accounts (see [Accounts](#accounts)) the app
  switches the session to the next account in order after the exhausted one that is logged in
  and whose limits are not known to be exhausted, and continues at once with the new account
  ("the session continues with another account"; no usage-limit notification, a notice names
  both accounts). When every account is exhausted it switches to the one whose limits reset
  first (if that is not its own) and waits for that reset. An account found exhausted when the
  app reads its limits before continuing makes it wait for that one in turn; each limit that ends
  a turn moves on to the next account. The wait remembers its account (`accountId`) and the
  account whose limit stopped the session (`limitedAccountId`). The switch stores the new account on the
  session (also for one that followed the default account), so that it does not go back to the
  exhausted one; each account is tried at most once until a turn gets through, the user waits,
  continues or changes the account, or the session ends. An account the user chose during the
  turn stands, and one switched to is tried even when its limits cannot be read.
- **Before the limit:** at the end of a turn the app looks at the 5-hour and weekly window of
  the process's account, with the latest known values (the plan usage is read again after a
  turn at most once a minute; otherwise the values the stream reported): at the switch
  threshold (`GET`/`PATCH /api/accounts/switching`, `{ threshold }`, 50–100, default 95,
  stored in `app_settings` under `accounts`; Settings → Accounts, "Switch accounts at") or
  more, it switches the session to the next account in order that is below it (and has no
  exhausted per-model week), between turns: no continuation, an info notice
  names both accounts, the next message goes to the new account (the idle process restarts
  with it, the conversation resumes; it waits up to 10 seconds for the turn's context read, a
  suggestion for the next message that comes later is lost with the old process). Only while the session waits for the user, without a
  limit wait, and with a process that can restart (no background tasks, no "work" wait of
  Claude, no previews), not to an account whose limit stopped a turn since one last got
  through, and not from an account the user chose at the threshold in the
  session's settings (kept in memory until they change it, it falls below the threshold or
  the limit stops a turn); a turn that started meanwhile is looked at when it ends. With no
  account below the threshold, or at 100, it stays until the limit stops a turn (above). The
  switch at the limit and new sessions without a chosen account prefer accounts below the
  threshold too, then any whose limits are not exhausted, then the one that resets first. A
  new session cannot choose an account at the threshold while another account of the
  provider is below it (409; `AccountDto.blockedForNewSessions`, the new-session form shows it
  as "near limit" and disabled, and its "Default" choice names the account
  the session starts with instead, e.g. "Default (Work; Personal near limit)"); when every
  account is at it, any can be chosen.
- **When it continues:** at the reset plus a minute. It reads the plan usage first (the probe
  process, as for the limits display): a window of the session still at 100 % (5-hour, weekly,
  or the one that was rejected) means waiting for its new reset; otherwise it continues. A
  reset that is not known (no `rate_limit_event`) is looked at after 5 minutes, after a
  continuation that hit the limit again, or when the limits cannot be read, after 30 minutes.
  Long waits are split into timers of at most an hour; the wait is stored, so it survives a
  restart (looked at 10 seconds after the start).
- **How it continues:** the messages the user sent meanwhile were queued (as during a turn:
  "sent when the usage limit resets", removable, "send now" sends them right away and ends the
  wait); they go to Claude then, in the running process or a new one that starts with the first
  of them. Without them the app tells Claude that the limit stopped its last turn and has reset,
  to continue where it left off and to check background tasks of that turn first (they may have
  ended with it). An Autofix run continues as one (it shows as going on again, and Stop Autofix works) if autofix is still on for its pull request
  and it is open, else as an ordinary turn; with held
  messages it is not continued as such: the user's messages go instead.
- **The user decides otherwise:** the session view shows a banner with "Continue now"
  (`limit.resume` frame, `POST /api/sessions/:id/limit-wait/resume`) and "Don't continue"
  (`limit.cancel`, `DELETE /api/sessions/:id/limit-wait`: the session waits for the next
  message, held messages are withdrawn). Ending or archiving the session ends the wait too; a
  turn that gets through meanwhile (one Claude Code starts by itself) ends it as well; one that
  fails otherwise or is stopped leaves the wait and its held messages. Claude Code's `rate_limit`
  errors of subagents (also background ones) do not count; a repository added during the turn
  the limit ended restarts the process once it is free, and Claude is told about it with the
  next message.
- **Meanwhile:** the PR automation starts no run (`acceptsAppMessage` is false); held messages
  live in memory and are withdrawn when the server stops.

### Accounts

Sessions can work with several subscription accounts (no API keys): Claude accounts for Claude
Code, ChatGPT accounts for Codex (see [Codex](#codex)). Settings → Accounts
lists them with their login (email, plan, organization from `claude auth status` or Codex's
`account/read`),
their limits and the actions: add (name, then the login), log in again, log out, rename, make
default, move up/down (the order), remove (not the main account).

- **Directories:** the main account is Claude Code's main directory (`~/.claude`, or
  `CLAUDE_CONFIG_DIR`). Every further account has `<main>/crm-accounts/<id>` with its own login
  (`.credentials.json`) and state file (`.claude.json`: account, onboarding, per-project trust);
  everything else is a relative symlink into the main directory, created (and completed with
  entries added later) before every process of the account: transcripts (`projects/`),
  `settings.json`, `CLAUDE.md`, skills, plugins, agents, commands, memory and Claude Code's
  per-session state. The shared directories (and an empty `settings.json`) are created in the
  main directory first, so that Claude Code of another account never makes its own. The user's
  MCP servers are managed in the main account: `mcpServers` of the main state file replaces the
  account's when they differ, unless Claude Code holds the account's lock
  (`.claude.json.lock`; the next start copies them). The helper `assets/claude-account-dir.cjs`
  does all of this, and removes a directory, as a session process (through the launcher, like
  the file helper); it refuses a `crm-accounts` or account directory that is a symlink and
  never writes
  through a symlinked state file (the main directory and the shared ones may be symlinks, e.g.
  skills from a dotfiles repository). Calls for the same account run one after the other.
- **Processes:** a session's Claude Code, its reviewer, and the probes (models, slash commands,
  plan usage) of an account run with `CLAUDE_CONFIG_DIR` set to the account's directory; only
  the main account gets `CLAUDE_CODE_OAUTH_TOKEN` (it would log every account in as the main
  one). Usage records keep the account (`usage_records.account_id`). The model list and the
  slash commands before a session's first process come from the default account.
- **Login in the UI:** `POST /api/accounts` (name) creates the account and starts
  `claude auth login --claudeai` as a session process with the account's directory; without a
  terminal it prints the login URL and reads the code from stdin. The UI shows "Open login
  page" and a field for the code (`POST /api/accounts/:id/login/code`), then the result; the
  login state is read again with `claude auth status` when it ends, at every start of the API,
  every 15 minutes and when the accounts are listed and the last read is older than 5 minutes
  (a login from a terminal, an expired one). `POST /api/accounts/:id/login` starts a new login (an expired one), `DELETE` cancels it
  (after 15 minutes it ends by itself), `POST /api/accounts/:id/logout` runs `claude auth logout`.
  Changes go to all clients as `accounts.changed` (all accounts, with their limits and logins).
- **Sessions:** `CreateSessionRequest.accountId` chooses the account; without it the default
  account, or, while its 5-hour or weekly window is at the switch threshold (see "Before the
  limit" above), the first logged-in one in order below it, else the first
  whose limits are not exhausted (the default when all are). `sessions.account_id` keeps it (`null` for
  older sessions: the default account). The session's settings switch it (`accountId` in
  `PATCH /api/sessions/:id` or `session.update`): stored at once, effective when the process
  is free (as after `switch_directory`), the conversation resumes from the shared transcript.
  A switch while the session waits for the old account's limit makes the app look at the new
  account's limits at once and continue if it has room. Removing an account
  (`DELETE /api/accounts/:id`: logout, then its directory) moves its sessions to the default
  account; it is refused (409) while a Claude Code process of a session (also one starting), a
  reviewer or a probe uses it, and from its start no process starts with it any more (sessions
  take the default account). The directory goes first: if that fails, the account stays.
  Limits are not read for logged-out accounts.

### Engines

The session core is engine-neutral: it starts processes through an `AgentRunner` of the session's
engine (`sessions.engine`, `claude-code` for every session so far; `GET /api/engines` lists the
engines with their provider of accounts and capabilities) and only knows the app's own model in
`apps/api/src/app/agent/agent-events.ts`:

- **Events** (`AgentEvent`): the process started (its conversation ID, mode, commands that need a
  terminal), commands changed, background tasks, activity of the main agent, a mode change by the
  agent, a limit window reported during a turn, a limit that ended the turn, a suggestion for the
  next message, conversation output (session events with the transcript entry they follow,
  images, whether the context grew) and the turn's result (cumulative usage per model).
- **Approvals**: the engine asks an `AgentApprover` (`AgentApprovalCall` → `AgentApprovalResult`,
  with `AgentPermissionUpdate`s for "allow for this session" and an approved plan's mode).
- **Data**: limit windows and plan usage, context usage, models, commands and stored history in
  engine-neutral types.

Claude Code is the first adapter (`claude-events.ts`, `sdk-agent-runner.ts`, `sdk-event-mapper.ts`,
`transcript-reader.ts`): it translates the Agent SDK's messages, `canUseTool`, usage answers and
transcripts into this model; only these files use the SDK. Accounts belong to a provider; a
session uses accounts of its engine's provider (its own default account per provider, the
automatic switch only among them). The tests drive the session core through the same adapter
(the fake runner translates the SDK-shaped messages tests push). The model list
(`GET /api/models?engine=…`), the plan usage probe and the permission modes are per engine;
a session is validated against its engine's modes (`ENGINE_PERMISSION_MODES`) and starts in its
engine's default (`ENGINE_DEFAULT_PERMISSION_MODE`) when none is chosen. A message an adapter
cannot translate is logged and skipped; the events of one engine message are handled as a whole.
The UI shows each engine in its own terms (its modes, its models) and leaves out what an engine
does not offer (`EngineCapabilities`: plan mode, slash commands, …); with one engine it shows no
engine choice. The independent reviewer runs with either engine (see
[Independent review](#independent-review)).

### Codex

Codex (OpenAI) is the second adapter (`apps/api/src/app/agent/codex/`), offered wherever the
server has it: the app depends on a pinned `@openai/codex` (kept current by the workflow
update-engines.yml, see "Engine updates") and runs its native binary for the platform; the
protocol types in `codex-protocol.ts` are written against `CODEX_VERSION`, which can be older;
`CODEX_EXECUTABLE` overrides it, `codex` on the PATH is the last resort. The Nix package wraps
it.

- **Process:** one `codex app-server` per session, as a session process, spoken to with JSON-RPC
  over stdio (as OpenAI's IDE extension does), with `CODEX_HOME` set to the account's home. A
  session is a Codex thread (`thread/start`, later `thread/resume` with the rollout's path);
  each message is a turn (`turn/start`; messages sent during a turn wait for its end),
  interrupting is `turn/interrupt` (also while the turn is still starting: sent once Codex names
  it). Threads run with full access, as Claude Code does; whether Codex asks is its approval
  policy, the session's mode: `untrusted` (the default: asks before commands not known to be
  safe), `on-request` (full access, the model decides when to ask and rarely does; not marked
  dangerous, the owner's decision), `never` (never asks; dangerous, like `bypassPermissions`).
  The session instructions go in as developer instructions; the repository's `CLAUDE.md` is
  read like an `AGENTS.md` where it has none (`project_doc_fallback_filenames`). Codex has no
  setting the app could use against its commit and pull request attribution (0.171 adds it
  when the ChatGPT workspace asks for it): the session rules forbid it, and the app removes
  `Co-authored-by: Claude|Codex` and "Generated with Claude Code|Codex" lines from the
  descriptions of pull requests it creates (`create_pull_request`, the Create PR button).
  Claude Code's
  repository memory and settings do not apply to Codex. The app's tools (`show_file`,
  `create_pull_request`, …) are dynamic tools that Codex calls back (`item/tool/call`); they
  show as `mcp__crm__<tool>` like Claude Code's. Codex fixes a thread's dynamic tools at
  `thread/start` and keeps them on `thread/resume`, so a Codex process always gets every tool
  of the app (`AgentEngine.fixedTools`): those that cannot run now (the GitHub tools without a
  GitHub repository, previews when they are off) are registered and refuse a call with the
  reason (`AgentTool.unavailable`). A thread started before an upgrade that added a tool does
  not have it (`thread/fork` would give a new thread without changing the tools either); such
  a call is refused as unknown. Context the app sends with a message (GitHub content) and its
  notes go in as the turn's `additionalContext` (`untrusted` resp. `application`), not as the
  user's input, so the history shows only what the user typed.
- **Translation** (`codex-events.ts`): command executions become `Bash` calls with their output
  and the script the model wrote (Codex reports `/bin/bash -lc '<script>'`; unwrapped for the
  tool calls, approvals and the push analysis),
  file changes `Write`/`Edit` calls with their diff, plans the to-do list, agent messages text
  (streamed), web searches and image views their tools; token usage the context meter; rate
  limit windows (300 minutes → 5-hour, 10080 → weekly) the limits; an error
  `usageLimitExceeded` ends the turn as a usage limit, so the automatic switch to the next
  ChatGPT account works as for Claude. Approvals (`item/commandExecution/requestApproval`,
  `item/fileChange/requestApproval`) are approval cards; "allow for this session" is Codex's
  `acceptForSession` and an exact rule the app keeps (`Bash(<command>)`, `Edit(<path>)` per
  changed file, the tool's name for the app's and the user's MCP tools), so later processes do
  not ask again either. Rules from "allow for this session" are always compared exactly (a
  command may contain `*`); only configured rules may be prefixes or wildcards, and those only
  for a single simple command. Input for a running command (`writeStdin`) and commands run on
  the user's behalf always ask, without "allow for this session"; a command whose quoting the
  app cannot read shows Codex's raw command too and is never allowed by a rule. Approval
  requests go to the user (`approvalsReviewer: 'user'`). The user's MCP tools ask through
  `item/tool/requestUserInput` (question ID `mcp_tool_call_approval…`) or an elicitation
  (`_meta.codex_approval_kind: mcp_tool_call`, the path Codex takes for user MCP servers; the
  running call is matched by server, `_meta.tool_name`, `_meta.tool_params` and thread, else
  the card is built from `_meta`): an approval card for `mcp__<server>__<tool>` with its
  arguments; Codex is answered "allow once" or "cancel". Other questions of the model
  use the question card. In `never` the app's tools run without asking unless the gate asks,
  as in `bypassPermissions`. A request Codex resolves itself (`serverRequest/resolved`), or
  one left open when Codex ends, closes its card. Switching the model back to the default
  sends Codex's default model with each turn (Codex keeps the last turn's model). When the
  app runs a git command itself (Autofix), Codex gets `decline` (it has no reason field) and the
  outcome as a note of the app sent into the running turn (`turn/steer`, with a client ID
  `crm-app:…` the history leaves out; with the next turn when the turn had ended). Requests the
  app cannot put to the user (other MCP elicitations, extra permissions) are answered so the
  turn goes on. Usage: Codex reports the thread's total for all models and restores it on
  resume, so only its growth in this process's turns counts, for the turn's model, on top of
  the usage the app recorded for the session (`AgentStartOptions.usageBaseline`). Limits:
  windows of the plan's main bucket (`limitId` `codex`), sparse updates merged.
- **History:** read with `thread/read` from the rollouts (`sessions/` of the base home, shared
  by all accounts), so a session continues after a switch of its account. Codex knows another
  home's thread only once resumed by its path, so the reader resumes it first, in the temporary
  directory, without passing a working directory (the session's may be gone), without the
  turns in the answer, with the user's MCP servers disabled (`config/read`, then
  `mcp_servers.<name>.enabled = false`) and without hooks (`features.hooks = false`). Deleting
  a session deletes its thread with `thread/delete` in every account home and the base home
  (rollout and Codex's databases), then removes any rollout left
  (`codex-account-dir.cjs remove-thread`, as a session process: only regular files with the
  thread's name in `sessions/` and `archived_sessions/`, no symlinks followed). Rollouts are
  looked up in `archived_sessions/` too. A session's next Codex process (e.g. after a switch of
  the account) starts only once the previous one has ended (`AgentRun.close` resolves on exit,
  SIGKILL after 5 s), so a thread is never written from two homes at once. Tools that had not finished show as not finished; the
  to-do list is not kept by Codex as an item.
- **Accounts:** ChatGPT accounts (subscription login only) have no main account: each has its
  own Codex home `<CODEX_HOME>/crm-accounts/<id>` (base: `CODEX_HOME`, else `~/.codex`) with
  its own login
  (`auth.json`) and state databases (never shared between homes), and relative symlinks to what
  all share in the base home: `config.toml`, `AGENTS.md` (both created empty in the base home
  when missing, so they are always linked), `hooks.json` (when there), `sessions/`,
  `archived_sessions/`, `prompts/`, `skills/`, `rules/`. The helper `assets/codex-account-dir.cjs`
  creates and removes them as a session process, like Claude's; an entry that should be a link
  but is a file of the account's own (Codex may replace a link when it rewrites the file) is
  kept and reported as a warning in the API log. Without Codex on the server, removing a
  ChatGPT account removes only its entry (its home stays, logged). The login is ChatGPT's device
  login through the app server (`account/login/start` with `chatgptDeviceCode`): the UI shows
  the page to open and the code to enter there (`AccountLoginDto.userCode`) and waits for
  `account/login/completed`; status and logout are `account/read` and `account/logout`.
- **Not offered by Codex:** plan mode and slash commands (the UI leaves them out).
- **Secrets:** `list_secrets`, `read_secret`, `request_secret` and `hand_over_secret` work the same (see [Secrets](#secrets)).
- **Reviews:** `CodexRunner.review` runs the independent reviewer with Codex (see
  [Independent review](#independent-review)).

## Remote Control sessions

Claude Code sessions that run elsewhere under Remote Control (`claude --remote-control` or
`/remote-control` in a terminal) can be read along and sent messages
(`apps/api/src/app/remote-control`, `apps/web/src/app/remote-control`). **Off by default**
(Settings → Remote Control, stored in `app_settings`): the app uses the interface of the Claude
apps, which Anthropic does not document. It may change at any time, and Anthropic's terms may
not allow it.

- **List:** while the session list is visible, its section "Remote Control" asks
  `GET /api/remote-control/sessions` every 15 s: the connected sessions of all logged-in Claude
  accounts with their state and status line, and per account why it could not be read. The API
  asks Anthropic at most every 10 s per account (sooner only for a session it does not know
  yet), and only when a client asks. It reads an account's first 100 sessions.
- **View** (`/remote/:accountId/:id`): the frame `remote.subscribe` on `/api/ws` answers with the
  newest page of the history (`remote.history`), then come `remote.event` and `remote.state`. The API
  keeps one stream to Anthropic per session looked at, whatever the number of clients,
  reconnects it, and closes it 30 s after the last client left. Earlier pages:
  `GET /api/remote-control/accounts/:accountId/sessions/:id/events?before=…`. The messages are
  translated by the same code as those of the app's own Claude Code sessions.
- **Messages:** `POST …/sessions/:id/messages` (`id`, `text`), text only, and only to Remote
  Control sessions, not to other sessions of the account. A waiting approval is shown but answered
  on the session's machine or in the Claude app (the view links there).
- **Not stored:** the database holds nothing but the switch, so search, usage, notifications and
  PR automation do not cover these sessions.
- **Logins:** the API reads the account's access token from Claude Code's `.credentials.json` each
  time it needs one, sends it only to `https://api.anthropic.com` (fixed in the code, redirects
  are refused) and neither stores nor logs it. It never uses the refresh token: these
  rotate, and a second program using them could log the account out. For an expired token it
  starts the short Claude Code process that reads the account's limits, which renews its own
  login, at most every 5 minutes (every minute while that process fails, e.g. without network);
  if that does not help, the list says to log in again.

## Previews of dev servers

Claude starts a dev server in its session (in the background, in the session's directory) and
makes it reachable for the user with the tool `expose_port` (port, name). The user opens the
running app in the browser, with hot reload, as if it ran locally: every preview gets a host
name of its own, so absolute asset paths and hot-reload WebSockets work unchanged.

- **Addresses**: `<session slug>-<port>.<preview domain>`, from `PREVIEW_URL` (e.g.
  `https://preview.example.com` gives `https://2026-11-20-k3x9q2-5173.preview.example.com`;
  `npm start` uses `http://preview.localhost:3000`, which browsers resolve to loopback). Slugs
  are unique, lowercase `[a-z0-9-]` with a random part, and ports have no dash, so labels are
  valid DNS labels (at most 53 characters) and never collide between sessions. A port is
  exposed by at most one session at a time. Without `PREVIEW_URL` previews are off and Claude
  does not get the tools.
- **Tools** (app's MCP server `crm`, no approval, the owner's decision): `expose_port` checks
  the port and returns the preview URL; exposing a port again renames the preview;
  `stop_preview` (port) ends it. Refused: the API's own port, ports another user listens on
  (root, the API), ports bound to other addresses than loopback or `0.0.0.0`/`::`, a port
  exposed by another session, more than 10 previews per session. A port nothing listens on
  yet is accepted (the preview waits for it). Claude cannot open the preview URL itself (see
  below) and tests on `localhost:<port>`.
- **Session view**: running previews in the session details (and a chip in the status strip) with state (running; not reachable, with
  the reason, e.g. "Nothing listens on port 5173"; stopped, checked every 3 s from the
  kernel's socket table), a link (new tab, no opener, no referrer), Embed and Stop; the
  history shows the same card where Claude exposed the port, and notes stopped previews
  (`preview.exposed`, `preview.stopped`, stored).
- **Stop** ends the forwarding (also open WebSockets); the dev server keeps running, Claude
  can expose it again. `POST /api/sessions/:id/previews/:previewId/stop`.
- **No idle shutdown while previews run**: dev servers Claude starts as background tasks of
  its Bash tool end with the Claude Code process (checked: after the idle timeout closed the
  process, such a server was gone, while one started with `nohup … &` survived). So a
  session with at least one active preview is never closed for idleness; when its last
  preview stops, the idle clock starts from then. The session view says so above the
  previews. A server restart still ends the processes (and their background dev servers);
  the previews then show "not reachable" until Claude starts the server again.
- **Session end** (End session, autoclose through `DevServers.stopSession`, cleanup, archiving
  and deleting)
  stops all its previews and the processes listening on their ports (SIGTERM, SIGKILL after
  5 s), but only processes the API started itself (descendants, or processes in its service's
  cgroup, see [Authentication](#authentication)) that hold a listening socket of the port;
  other programs of the user listening there are left alone. Which session started a process
  cannot be told (all sessions run as one user), so this is the process behind the exposed
  port, whichever session started it. Dev servers Claude
  started but never exposed are not found; they end with the Claude Code process if they ran
  as its background tasks.
- **No automatic detection** of newly listening ports: the socket table shows a listener's
  owner, but all sessions run as the same user, so a port cannot be attributed to the right
  session reliably; previews come only from `expose_port`.

### The proxy

The API forwards preview hosts itself (Node's `http`, no proxy library: the parts that need
care — checking every upstream connection, header rules, upgrades — are what a library would
not do, and streaming is `pipe` with backpressure). A gateway in front of the HTTP server
takes every request and WebSocket upgrade whose `Host` lies in the preview domain before
Express or the WebSocket server see it: preview hosts serve nothing of the app (no `/api`,
no app shell, no `/api/ws`; those paths go to the dev server), and the app's host serves no
preview. Unknown names in the preview domain (also deeper ones and the domain itself) get a
plain 404 page, stopped previews 410.

- **Upstream**: only `127.0.0.1`/`::1` at the exposed port. Before a connection is used, the
  socket that accepted it is looked up in `/proc/net/tcp*` and must belong to the API's user
  (which the sessions share), whatever listened when the port was exposed; the API's own port
  is always refused. Not enforceable: which session's process listens (one user for all
  sessions); any service of the user's on loopback could be exposed (never the API's port).
- **Headers to the dev server**: `Host: localhost:<port>`; `Origin` and `Referer` of the
  preview itself become `http://localhost:<port>` (host and CSRF checks of Vite, webpack,
  Next.js and others pass as locally); a foreign `Origin` is passed on as it is; any other
  `Referer` (the app's page that embeds the preview) is dropped. Dropped: `Cf-*` (the Access
  token `Cf-Access-Jwt-Assertion`, the identity, client IP), `X-Forwarded-*`, `Forwarded`,
  `X-Real-IP`, `True-Client-IP`, `CDN-Loop`, hop-by-hop headers, and the cookies
  `CF_Authorization`, `CF_*`, `__cf*`.
- **Headers to the browser**: `Location` to `localhost:<port>` points back to the preview;
  `Set-Cookie` loses its `Domain` attribute (cookies stay host-only on the preview host; a
  preview cannot set cookies for the parent domain through its responses).
- **Unavailable dev server**: refused connection → 502 page "The dev server is not running"
  that reloads every 5 s (navigations) or `Retry-After` (other requests); no connection within
  10 s → 504; no answer within 120 s → 504; the dev server closing the connection before an
  answer → 502. After the answer started, a broken connection ends the response. The pages
  are the app's own (no scripts, `default-src 'none'`, `no-store`).
- **WebSockets** are forwarded with the same rules, then bytes both ways. Upgrades whose
  `Origin` is not a preview host (any preview: a front end may talk to its back end on another
  port) are refused with 403, so other sites cannot open the dev servers' hot-reload sockets;
  clients without `Origin` are not browsers.

### Previews and the app's security

A preview serves what Claude or a repository wrote, in the owner's browser, on a host next to
the app's. It is treated as a hostile page:

- **Calling the API**: a preview is another origin than the app. Its requests to the app
  carry `Origin: <preview>`, which the request guard refuses (403) for every HTTP request and
  WebSocket upgrade, also when the browser sends the app's cookies along (the app and
  `*.preview.example.com` are the same _site_, so `SameSite=Lax` cookies are sent on
  same-site requests); preview origins are refused even if listed in `ALLOWED_ORIGINS`, and
  the configuration refuses app hosts inside the preview domain. Requests without `Origin`
  (`<img>`, `<script>`, no-cors `fetch`) carry `Sec-Fetch-Site: same-site` and are refused
  as well (checked in the browser: an `<img>` and a no-cors fetch of `/api/sessions` from a
  preview page were refused with 403).
  Preview host names are refused by the request guard as the app's host (a second line
  behind the gateway, which matters for `*.localhost`).
- **Cookies and storage**: Cloudflare Access sets `CF_Authorization` per application host
  name, host-only, by default `HttpOnly`, `Secure`, `SameSite=Lax`. The app's cookie (on
  `crm.example.com`) is neither readable by a preview nor sent to preview hosts; the proxy
  removes Access cookies and headers before the dev server, so neither the dev server nor its
  server-side code sees a token. Storage, IndexedDB and the service worker are per origin:
  a preview has its own, and cannot register a service worker for the app's scope.
- **The preview's own token**: previews need an Access application of their own, with its own
  audience (`PREVIEW_ACCESS_AUD`), which the API never accepts (it checks `CF_ACCESS_AUD`),
  and the preview gateway accepts only that audience. Even a preview token that leaked
  (a page reading a non-`HttpOnly` cookie and sending it away) cannot drive the API; it
  could open other previews until it expires. The app refuses to start when
  `PREVIEW_ACCESS_AUD` is missing or shares a tag with `CF_ACCESS_AUD`, and if Access issues
  the app's audience on preview hosts (one application for both), every preview request is
  refused. Remaining: a preview can set cookies for the parent domain from script
  (`document.cookie`, `Domain=example.com`), e.g. a bogus `CF_Authorization`; that can
  disturb the owner's sign-in (the app shows "sign in again"), not act as the owner. A
  separate registrable domain for previews removes even that, at the price of embedding
  (cross-site frames do not get `SameSite=Lax` cookies).
- **Embedding**: the app's CSP allows frames from `'self'` and exactly the preview hosts
  (`frame-src 'self' https://*.preview.example.com`); the app itself still may not be framed
  (`frame-ancestors 'none'`), also not by a preview. The frame is
  `sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups"`,
  `referrerpolicy="no-referrer"`, `allow=""`. `allow-same-origin` gives the preview _its own_
  origin (dev servers need storage, cookies and their WebSocket; without it the origin would
  be opaque, `Origin: null`); it cannot reach the app's because the hosts differ (Chrome's
  console warning about the combination concerns same-origin frames). Without
  `allow-top-navigation` it cannot navigate the app's window; popups stay sandboxed. What it
  breaks: links with `target=_top` and OAuth redirects of the previewed app (use New tab),
  camera, microphone and other permission policies. Behind Access, a preview host the
  browser has no cookie for yet shows nothing in the frame (the Access login cannot run in a
  frame): open it in a new tab once.
- **Session processes** cannot open previews (refused by peer user like the management API,
  in either auth mode) and cannot call the stop route; they expose only through their own
  tool.

Checked in a browser (Chromium, app on `crm.localhost`, previews on
`*.preview.crm.localhost`, i.e. same site as in production) with a hostile page served
through a preview, directly and embedded: `fetch` of the app's API with credentials blocked
(403 from the guard, CORS), a no-cors POST refused (403), `/api/ws` refused (403), the app's
cookie and `localStorage` invisible, registering a service worker for the app's scope
refused (SecurityError), framing the app blocked (`frame-ancestors`), and, embedded,
`parent.document`, `parent.localStorage` and `top.location` refused.

### Setting it up at deployment

1. **DNS and tunnel**: a wildcard route for the preview domain in the Cloudflare Tunnel, e.g.
   public hostname `*.preview.example.com` → `http://localhost:8080` (the app's one port; the
   tunnel keeps the `Host` header), and the DNS record `*.preview` as CNAME to the tunnel
   (`<tunnel id>.cfargotunnel.com`, proxied). No further published ports.
2. **Certificate**: Cloudflare's Universal SSL covers `example.com` and `*.example.com`, not
   `*.preview.example.com`; a second-level wildcard needs an Advanced Certificate (or choose a
   first-level preview domain, e.g. `PREVIEW_URL=https://preview-example.com`, a separate zone).
3. **Access**: a second self-hosted Access application for `*.preview.example.com` with the
   same policy (the owner's Google login), cookie settings: HTTP Only on (default), SameSite
   Lax (the default; the embedded frame is same-site with the app). Its Application Audience
   tag goes into `PREVIEW_ACCESS_AUD`. Do not add the preview hosts to the app's application.
4. **Variables**: `PREVIEW_URL=https://preview.example.com`, `PREVIEW_ACCESS_AUD=<tag>`; keep
   `ALLOWED_HOSTS` the app's host only (the preview domain must not be in it).

## Desktop in the browser

With `DESKTOP_DISPLAY` (on a machine with an X desktop, not in the image; see
[Claude in Chrome](#claude-in-chrome) for the container) the Desktop page
shows the machine's X desktop, e.g. the xrdp session of the user (`:10`), so that any window can
be seen and used from the browser, not only web apps, and without host names of its own.

- **Stream**: the API starts `x11vnc` on the display when the first viewer connects (it ends
  30 s after the last one left), listening on a Unix socket in a directory of its own (`0700`)
  and on no TCP port, so no other user of the machine can connect and no VNC password is used
  (x11vnc of nixpkgs listens on IPv6 despite `-rfbport 0`, hence `-rfbportv6 -1 -no6
-localhost`; after the start the API checks the process's sockets against the kernel's TCP
  tables and stops a server that listens anyway).
  The page connects with noVNC to the WebSocket `/api/desktop/vnc` on the app's own domain;
  host, origin and sign-in are checked as for `/api/ws`, and the binary RFB frames go both ways
  unchanged. Close code `4409` with the reason means the desktop cannot be shown (not running,
  x11vnc failed).
- **The desktop session**: the desktop counts as running when its X socket exists and a process
  of the user runs on it (after a reboot, before the first RDP sign-in, the page says so). For
  programs the API starts there it takes the environment of the oldest process on the display
  that has the session's D-Bus and names the desktop (`XDG_CURRENT_DESKTOP` or
  `DESKTOP_SESSION`: on Cinnamon its daemons, not `Xorg` or xrdp's helpers), and of it only the
  session's variables (`DBUS_SESSION_BUS_ADDRESS`, `XDG_*`, `LC_*`, `PATH`, …).
- **Page**: fitted to the page or at full size (dragging pans), mouse, keyboard and touch (noVNC's
  gestures); a window list (`wmctrl -lGx`, without the desktop's own window and sticky panels)
  where a tap brings a window to the front, maximized (`POST /api/desktop/windows/:id/activate`);
  for phones a field whose text is typed on the desktop (keysyms) and buttons for Enter, Tab,
  Esc, Backspace and the arrows. `GET /api/desktop` (state), `GET /api/desktop/windows`.
- **Claude in Chrome**: with `DESKTOP_CHROME=on` every Claude Code session (not Codex, not
  reviews) runs with `--chrome`. Before it starts, the API checks whether Chrome runs with the
  profile (its `SingletonLock` points to a live Chrome process of this host) and otherwise starts
  it with `systemd-run --user` as a unit of the user's service manager, with the desktop
  session's environment (Chrome reaches the keyring for its saved sign-ins through the session's
  D-Bus; the values go through `systemd-run`'s environment, the command line names only the
  variables), so it outlives the app's service; it waits up to 15 s for Chrome. Without the
  session's environment Chrome is not started. If Chrome does not run the session starts without
  `--chrome`; missing preconditions are checked on every start, and after a start that was tried
  and failed, session starts do not try again for 5 minutes (the page's button always does). The extension and its native host must be set up in the profile, as
  for `claude --chrome` in a terminal. `POST /api/desktop/chrome/start` starts it from the page.

## Notifications

Sessions run unattended, so the API reports what needs the user over Web Push, switchable per
event on the Settings page (stored in `app_settings`):

| Event                         | When                                                                                                       | Withdrawn when                           |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Claude needs you              | an approval request, a question or a plan to review                                                        | it is answered or cancelled, anywhere    |
| Turn finished                 | a turn ended and Claude waits for the next message (not after Stop or a denial)                            | the next turn starts or the session ends |
| Session hangs                 | a running turn without any event for `SESSION_STALL_MINUTES` (once per stall)                              | activity resumes or the turn ends        |
| Session failed                | the session failed, or a setup script failed and the first message is held back                            | the session continues                    |
| Automerge needs you           | Claude asked for the owner's decision, GitHub refused the merge, or threads stay open that no run works on | –                                        |
| Removed from merge queue      | a merge queue removed a pull request without merging it, and no autofix run works on it                    | –                                        |
| Pull request merged or closed | a pull request of the session was merged or closed (reported by the PR automation)                         | –                                        |

Ending a session ("End session") notifies nobody. Notifications carry the session title and
its repositories, approvals the action and the command or file path (shortened, relative to
the clone), questions the first question; a tap opens the session.

**Nothing is sent about a session that is in front of the user.** Every window of the web app
reports over the WebSocket which session it shows and whether the user is active there
(`presence` frames: page visible and focused, input within the last 5 minutes), repeated every
30 seconds; the API counts a report for 75 seconds (a phone put away stops repeating it). A
subscription alone does not count.

**Web Push** (`apps/api/src/app/notifications/web-push.channel.ts`, library `web-push`): every
browser or device that turned notifications on (Settings page, on a click; the permission
prompt needs a user gesture) is stored in `push_subscriptions`. Messages are encrypted for each
device (RFC 8291) and signed with the server's VAPID key (RFC 8292). The VAPID keys are
generated on the first start into `DB_DIR/vapid-keys.json` (mode `0600` in the API's `0700`
data directory; a looser mode is corrected at startup) or taken from `VAPID_PRIVATE_KEY_FILE` /
`CRM_SECRET_VAPID_PRIVATE_KEY`; the private key is never returned by the API, logged or given
to other processes. Changing the keys means turning notifications on again on each device.
Subscriptions the push service reports gone (404, 410) are removed. Each notification has a
tag; a later one with the same tag replaces it, and a withdrawal closes it on the device (sent
with the same `Topic`, so a push service still holding the notification for an offline device
replaces it). Apple's push service gets no withdrawals: Safari requires every push to show a
notification and revokes subscriptions otherwise, so on iPhone and iPad a notification that
is no longer current stays until it is dismissed or tapped (the session then shows the
current state). On iOS and iPadOS Web Push works only in the app added to the Home Screen;
the Settings page says so in Safari.

**Allow and Deny in the notification**: approval notifications of tool uses offer "Allow
once" and "Deny" where the platform shows buttons (not on iOS). The service worker sends the
answer as an ordinary request of the app to `POST /api/notifications/approval-actions`
(session, request, `allow` or `deny`), with the browser's cookies: the request passes the
Cloudflare Access check and the request guard like every other one, and the notification
carries no token that would let anyone holding it answer. The route answers only that pending
request of that session: Allow is allow once (never "for this session", never a mode change),
Deny is a denial without message (the turn stops). A request answered or cancelled before is
left as it is (`already_resolved`, and the notification says so). Pushes that update more than
the session branch (force, delete, other branches, everything) get no Allow button (and the
route refuses Allow for them): their warnings do not fit a notification. If the answer does not
get through (expired Access session, offline, server error), a notification says "Not
allowed: still waiting" and the session opens, through the Access login if needed, with the
request still pending.

A "Send test notification" button sends one to every subscribed device.

**For the PR automation**: `NotificationsService` (exported by `NotificationsModule`) has
`notifyAutomerge(sessionId, pullRequest, kind, detail)` (`held` with Claude's question,
`failed` with GitHub's reason, `waiting` for threads nobody works on) and
`notifyPullRequestClosed(sessionId, pullRequest, note)` (merged or closed by
`pullRequest.state`; `note` says what autoclose did, e.g. that a clone was kept, or that it
waits for the CI of the merge commit) and `notifyMergeCiFailed(sessionId, pullRequest, detail)`
(the CI after the merge failed; replaces the merge's notification); preferences
and presence apply as for the other events. The PR automation sends each once per
pull request.

## Web app (PWA)

The web app is an installable PWA (`apps/web/public/manifest.webmanifest`, icons in
`apps/web/public/icons`, made from `assets/icon/*.svg`) with a service worker
(`apps/web/src/sw/`, built by `apps/web/scripts/build-service-worker.mjs` into `/sw.js`; the
web build runs it first):

- **Offline shell**: the app's page is fetched from the network first and cached; the built
  files are cached as they load (the app preloads all pages after the start). Offline, after
  4 seconds without an answer, or when the tunnel in front answers with an error because the
  server is down (502, 503, 504, 52x, 530), the app starts from the cache. The session list
  shows the last list this browser loaded, marked as stale with its time, and reloads when
  the connection is back. `/api` is never cached by the service worker, and other origins
  (previews of dev servers among them) are never handled. Only the app's own
  page is cached as shell: redirected answers, non-HTML answers and pages that are not the app
  (e.g. the Access login page) are never stored.
- **New versions**: the server sends `index.html`, `sw.js` and its other files without a hash
  in their name with `Cache-Control: no-cache` and an ETag from their content
  (`apps/api/src/app/web/web-files.ts`); Express's own ETag (size and modification time) stays
  the same across Nix builds, so browsers kept the old app. Hashed files are cached as
  immutable. `GET /api/health` reports the build the server serves (`webBuild`: the names of
  the hashed entry files in its `index.html`); the page compares it with its own at the start,
  when it becomes visible or goes online, when its WebSocket reconnects, and every 10 minutes.
  On a mismatch within 15 seconds of loading it reloads itself (at most once a minute per tab,
  so a cache that still serves the old build cannot loop); later the next navigation to
  another page loads that page in full (also after a navigation that failed because a file of
  the old build is gone), and until then a banner offers "Reload". It never loads a page by
  itself while something would be lost (`UnsavedWork`: unsent text or attachments, also of
  other sessions, a filled or shared new-session form), offline, or without `sessionStorage`
  for its guard. Deep links are never answered with a 304 by date (`If-Modified-Since` is
  ignored for unhashed files, as Cloudflare may drop the ETag on the way), and the service
  worker never keeps an HTML answer as a file.
- **Expired Cloudflare Access session**: API calls then end at the Access login (a redirect
  that fetch reports as a network error, or a `401`/`403` from Access or the API's own token
  check). The app then asks the health endpoint without following redirects; a redirect or a
  `401`/`403` there comes from Access, so it shows "Your sign-in has expired" with "Sign in
  again", a full navigation that goes through the Access login and back. A WebSocket that
  cannot connect triggers the same check. Navigations pass redirects to the browser
  untouched. With `AUTH_MODE=none` none of this triggers.
- **Badge**: the app icon shows the number of sessions blocked on the user: an open
  approval request, question or plan, or a failed setup script holding the first message
  back (`needsUser` in the shared types). A session whose turn finished and that waits for
  the next message does not count. Set by the open app and by every push message (Badging
  API, installed app).
- **App shortcut**: "New session" (`/new`, the cursor goes into the form; the older
  `/?new=1` is forwarded there).
- **Share target**: links, text and images shared to the installed app become a new session's
  prompt and images: the service worker takes the operating system's form post
  (`POST /share-target`, multipart) itself, keeps it in the Cache API (dropped after a day if
  unused) and opens `/new?share=<id>`; the new-session form is filled in and the images are
  uploaded like attached ones (`POST /api/attachments`). The API never sees the form post,
  so its request guard stays JSON-only.
- **Layout**: on phones a bottom bar with Sessions (with the number of sessions that need
  the user), Repos, Usage and Settings on the top-level pages; detail pages (a session, its
  changes, a new session and Settings' Workspace cleanup) get the whole height
  and a back arrow in their app bar. From 840 px the destinations are a rail on the left. The
  start page lists the sessions grouped by their main repository (`Scratch` for scratch
  directories; the group with the newest change first), in each a card of the sessions waiting
  for the user (needs you, ready, failed, finished) above a card of those in progress (preparing,
  running, background, CI, usage limit), each newest change first; further repositories of a session
  stand in its row (`+ acme/lib`). Search above, a button to the archive below; each row
  says what the session needs ("Approve command", "Approve repository", "2 questions", "Plan
  ready", from `SessionDto.pendingRequests`: kind and count only). "New session" (a floating
  button on phones) opens `/new`. The shell has no Material modules, so the start bundle
  stays small; pages load lazily.
- **Session view**: the app bar (title, repositories and branch, Rename, Changes), a sticky
  status strip (what the session needs, context, pull request, tasks, previews, model and
  permissions), the conversation (tool calls as compact rows with paths relative to the
  session's directories; the preparation as one row) and a dock at the bottom: the pending
  approval, question or plan with its buttons always in view (long content scrolls inside
  the card), queued messages collapsed to a count, and a one-row composer. Everything else
  (status, context, tasks, repositories, push and pull requests with their CI checks and
  automation,
  previews, model and permissions, usage, plan limits, end, clean up, archive, delete) is in
  the session details: full screen on phones, a drawer on desktops, a permanent column from
  1360 px. From 1100 px the session list stays on the left of an open session.
- **Look**: one Angular Material M3 theme (`apps/web/src/styles/`): graphite neutrals, one
  cool accent, amber only for "needs you", small radii, compact type and monospace for paths,
  branches and commands; light and dark follow the system. Components use the
  `--mat-sys-*` and `--app-*` tokens only; icons are inline SVG (`app/ui/icon.ts`), dates are
  English with the day before the month and a 24-hour clock, in the browser's time zone
  (`app/ui/dates.ts`), and shared pieces (status badge, banner, dialog, side panel, page app
  bar) are in `app/ui/`.
- The manifest is loaded with credentials (`crossorigin="use-credentials"`), as Cloudflare
  Access needs its cookie for it.

## Repositories and session clones

```
WORKSPACE_DIR/repos/acme/app                          mirror (bare), cloned once, then fetched
WORKSPACE_DIR/repos/local/new-tool                    local project: mirror without remote
WORKSPACE_DIR/sessions/fix-login-k3x9q2/acme/app      session A's clone, branch claude/fix-login-k3x9q2
WORKSPACE_DIR/sessions/add-export-7pd2mz/acme/app     session B's clone of the same repository
WORKSPACE_DIR/sessions/add-export-7pd2mz/acme/lib     session B's second repository
WORKSPACE_DIR/scratch/quick-question-p0a1b2           session C: scratch directory, no git
WORKSPACE_DIR/attachments/<session-id>/<message-id>/  copies of files attached to messages (read-only)
```

Each repository has one **mirror**: a bare repository that keeps the remote's branches as its
own branches and its tags; it is cloned from the network once and then only fetched. Nobody
works in it. Each session gets, per repository, its **own complete clone** of the mirror
(`git clone --local`): the objects are hardlinked, so a clone costs almost no disk space and
no network, but refs, stash, tags, config, hooks and index belong to the clone alone. No
alternates are used, so the mirror's `git gc` cannot break a clone. `origin` of the clone
points to the real remote (fetch and push go there), its `origin/*` branches match the
freshly fetched mirror, and the branch `claude/<slug>` is checked out at the base commit,
without upstream. A session's directories sit together in `sessions/<slug>/`, so discarding a
session is deleting that directory.

Hardlinks need one filesystem: `repos/`, `sessions/` and `scratch/` are subdirectories of
`WORKSPACE_DIR`. The API warns at startup if they are on
different filesystems; git then copies the objects, which is correct but slow and large.

**Local projects** (`local/<name>`, created on the Repositories page or with "New project" in
the new-session form) are repositories without remote. Their mirror starts with an empty
commit on `main` (authored with the configured commit identity), so every session has a real
base commit and parallel first sessions share history; sessions clone it like any other
repository, with the mirror as `origin`. A session's work reaches later
sessions only when it is brought into the project's `main`: `GitService.fastForwardMirror`
fast-forwards `main` of the mirror to the session branch (merge `main` into the session
branch first if it moved on); the cleanup offers that as "merge". Pushes from session
clones into the mirror may only fast-forward and never delete branches. Attaching a GitHub
remote later turns the project into a normal repository without moving data: "Put on GitHub"
on the Repositories page (`POST /api/repositories/:id/github`) sets the mirror's remote, pushes
its branches and tags, and points the existing session clones' `origin` there (see
[GitHub](#github)).

**Scratch sessions** ("No repository") get an empty directory of their own without git.

### Data model

- `repositories`: owner, name, clone URL (`null` for local projects), default branch (as last
  fetched), path of the mirror, setup script, clone/fetch times and last error;
  `github_repository_id` for repositories registered from GitHub (fetched, cloned and pushed
  with the owner's token).
- `sessions`: title, model, permission mode, status, the `slug`, the `pending_message` (the
  first message while it has not been sent to Claude), `archived_at` (archived sessions).
- `deleted_sessions`: per deleted session its title and repositories as they were, so its
  usage stays attributable; `usage_records` (tokens and cost per request and model) have no
  foreign key and keep the deleted session's ID.
- `search_documents` with the FTS5 table `search_index` (trigram tokenizer, external content,
  kept in sync by triggers) and `search_sessions` (what each session's entries were built
  from), see [Search](#search).
- `session_directories`: the session's directories in order; position 0 is the working
  directory, the others are additional directories. `kind` is `clone` (with `repository_id`,
  `branch`, `base_branch`, `base_commit` — the commit the branch started at, the fallback
  comparison point of the session diff — and `setup_status`), `scratch`, or `directory` (sessions from before session
  clones). `state` is `pending`, `ready`, `failed` or `removed`. This table is the only source
  of a session's directories (the former `sessions.cwd` was migrated into it). Repositories
  added while the session ran have `added_at`, `added_by`, `addition_state` (`preparing`,
  `failed`, `held`, `ready`; only `ready` ones are given to Claude), `addition_error` and
  `announce` (Claude still has to be told about it).
  `pushed_commit`/`pushed_at`: what was last pushed of the session branch (by button, or seen
  after an approved push by Claude).
- `pull_requests`: per session clone (session and repository) the pull requests created by
  button or by Claude: number, URL, title, state (`open`, `closed`, `merged`), draft, head and
  base branch, creator (`user`/`claude`), opened/closed/merged times and when the state was
  last read from GitHub (open ones at most once a minute when the session is opened), the
  head commit, and the PR automation per pull request: `autofix` (`autoclose` is unused
  since autoclose is the session's, `sessions.autoclose`), the head commit whose failed checks were handled, the
  time after which reviews are new, the last run and what triggered it, whether a run is
  going on, when the merge or close was handled; for automerge: `automerge`, the hold
  (`automerge_held_at`, `automerge_hold_reason`: Claude's question), the head commit GitHub
  refused to merge and why, what a ready head commit waits for
  (`automerge_waiting`), and the head commit the owner was told about stuck threads for;
  for the review loop: `review_loop`, its phase (`review_loop_state`: `review`, `fix`,
  `done`), the rounds finished, the diff fingerprint the last round reviewed, failed
  reviews in a row and why it pauses (`review_loop_paused`);
  for merge queues: the head commit the app or Claude added (`merge_queued_sha`, when, place,
  GitHub's entry state, the merge group's commit) and a removal waiting to be handled (head
  commit and GitHub's reason);
  `checks`: the CI checks of the head commit as last read, for the view (JSON);
  after a merge with autoclose: the merge commit (`merge_commit_sha`) and where autoclose
  stands with its CI (`merge_ci_state`: `waiting`, `failed` (Claude still to be told),
  `reported`, `passed`, `none`), when a failure was seen (`merge_ci_failed_at`) and when it
  was seen passing or without CI (`merge_ci_settled_at`).
- `sessions.autoclose`: autoclose of the session (off by default); `pull_requests.autoclose_ignored`:
  the pull request was merged or closed already when autoclose was turned on, so its close
  does not count (turning autoclose on ends nothing).
- `sessions.autoclosed_at`: when autoclose ended the session; clones still `ready`
  afterwards were kept because they hold work that is not on GitHub.
- `session_turns`: when each turn of a session started and ended, so the PR automation can
  tell comments Claude wrote as the owner during a turn from the owner's own (see
  [PR automation](#pr-automation)).
- `app_settings`: settings edited in the UI (key, JSON value): under `notifications` which
  events are notified about. Rows `gitAuthorName`/`gitAuthorEmail` of earlier versions are
  unused (the commit identity comes from the environment).
- `message_contexts`: per user message with GitHub references or untrusted context: the
  references as resolved, the context text Claude got, the transcript UUID of the context
  message and the origin (`user`, or `app` for messages the app composed).
- `push_subscriptions`: the devices that receive Web Push (endpoint, keys, readable label,
  last success or error); removed when the push service reports them gone.

### How a session gets its directories

1. `POST /api/sessions` with `repositories: [{ repositoryId, baseBranch? }, …]` (the first is
   the main repository), `newProject: { name, github? }` (creates the project, local or
   [on GitHub](#local-projects-on-github), and makes it the main repository), or `scratch: true`. The request is validated and a slug is chosen:
   the date (in the time zone `TZ` names, else UTC) plus 6 random characters (`crypto.randomInt`), e.g. `2026-11-20-k3x9q2`,
   unique among sessions and directories. Nothing of the title or prompt goes into it, so the
   branch pushed to the remote and the directory names reveal nothing of the task.
2. Per repository, in parallel: the mirror is created on first use, otherwise fetched. If the
   fetch fails but a mirror exists, the session starts from the last fetched state and a
   warning names its age. Then the session clone is created from the base branch (default
   branch unless chosen). Events `prepare.progress` report each step.
3. If any clone cannot be created (no mirror, unknown base branch, …), the session's other
   directories are removed again and the session is `failed` with an error naming the
   repository. A preparation cut off by a server stop is rolled back the same way on the next
   start.
4. The setup scripts run one after another in their clones (`bash -e -o pipefail`, with
   `CRM_SESSION_ID`, `CRM_SESSION_SLUG`, `CRM_REPOSITORY`, `CRM_CLONE`, without the app's
   secrets), with `SETUP_SCRIPT_TIMEOUT_MINUTES`. Output streams as `setup.output` events
   (stored, at most 256 KB per script; the end is kept in `setup.result`).
5. If all setup scripts succeeded, the prompt goes to Claude and the status becomes
   `running`. If one failed or timed out, the session waits with the prompt pending
   (`pendingMessage`); Claude gets nothing until the user sends the prompt anyway
   (`pending.send`), runs the failed scripts again (`setup.rerun`; on success the prompt is
   sent) or ends the session. Ending the session during the preparation stops the setup
   script and does not send the prompt.

### Adding repositories to a running session

A session can get a further repository while it runs, so that Claude continues in the same
conversation with both (e.g. a change to an app that also needs one in the server's NixOS
configuration). Two ways in:

- **By the user**: "Add repository" in the session details (Repositories and pull requests),
  with the choices of the new-session form: a repository (registered, a local project or any
  from GitHub, in one field), one by clone URL, a new project, local or on GitHub (new ones are
  registered first, through the same routes and validation as in the form), and the base
  branch. `POST /api/sessions/:id/repositories` with `{ repositoryId, baseBranch? }`.
- **By Claude**: the tool `add_repository` (`repository` as `owner/name`, or `url`; optional
  `base_branch`; `reason`). It asks like any tool, as the session's permission mode and rules
  say (it runs without asking in `bypassPermissions`, for example). Before anything is asked,
  the call is checked as the form would check it
  (`apps/api/src/app/workspaces/repository-additions.ts`): a registered repository or local
  project by name, a repository the owner's GitHub account can access by name, or a clone URL
  under the form's rules; local paths and `file://` are refused (Claude names no paths on the
  machine), as are repositories the session has already ("already part of this session: its
  clone is …"); refusals go back to Claude without asking. The approval shows the repository,
  where it comes from (GitHub, clone URL, local project; whether it is registered yet), the
  base branch (or the default branch) and Claude's reason as plain text (untrusted, never
  rendered). It reads "Approve repository" in the session list and status strip, and the
  notification's Allow and Deny work as for a command. An approved call runs with exactly what
  the approval showed (kept by tool use ID, used once); a call that was not asked is checked
  the same way when the tool runs. Unregistered repositories are registered only then.

What happens then is the same for both: the repository gets its own clone
`sessions/<slug>/<owner>/<name>` from its mirror on the session branch `claude/<slug>`
(clone and setup script exactly as at session start), shown in the history as one "Add
repository" row with
its fetch, clone and setup steps (`prepare.progress` with step `add`, and an `addition` ID on
all its events). One repository is added at a time per session; cleanup, archive and delete
wait for it, and ending the session stops its setup script. Afterwards it is a directory like
the others: push and pull requests, the session diff, `@` and `#`, PR automation, cleanup,
archive, delete, search and statistics (a session's usage counts under all its repositories,
now including the added one).

**How Claude gets it, without a restart.** Claude Code takes its directories at process start,
but the bundled Claude Code (since 2.1.322, Agent SDK 0.3.322) also takes further ones while it
runs: the app sends the flag settings again (`Query.applyFlagSettings`) with
`permissions.additionalDirectories` listing the added clones (plus the launch settings'
`permissions`, which that call replaces). Checked with the bundled Claude Code against a local
fake Messages API: a `Read` of a file in the added directory, which asked before, ran without
asking afterwards, both between turns and when applied from inside an in-process tool call in
the middle of a turn, and Claude Code's next request carried a system reminder "Environment
update – Additional working directories added: <path>". (An allow result with
`updatedPermissions: addDirectories` behaves the same but exists only in an approval; the
`register_repo_root` control request accepts only subdirectories of existing directories.)
So:

- added while no turn runs: the process gets the directory at once; Claude is told the
  clone's path, branch and base branch with the next message, as a note of the app sent before
  it (`client_composed`, `shouldQuery: false`, `isSynthetic`, like untrusted context; not shown
  as a message of the user);
- added while a turn runs: the same, at once; Claude Code mentions the new directory with its
  next request in that turn, the app's note comes with the next message;
- added by Claude's tool: the tool waits until the clone and the setup script are done and
  tells Claude in its result where the clone is (path, branch, base branch and commit), or
  that it is not available and why. The turn goes on, so the history reads as one piece of
  work;
- no process: the next one starts with the directory and the note.

If a Claude Code (e.g. one set with `CLAUDE_CODE_EXECUTABLE`) cannot add directories, the app
restarts the process with resume instead: at once when no turn runs, after the turn when one
runs. For Claude's own call the tool result says so ("end your turn now"), and after the turn
the app continues the session with a fixed message of its own (`origin: 'app'`) saying that
the repository is now available at its path; queued messages follow as usual.

**Failures leave the session usable.** If the clone cannot be made (unreachable remote,
unknown base branch), what was created is removed again (`addition_state` `failed`, nothing on
disk); if the setup script fails or times out, the clone stays but is not given to Claude
(`held`). Messages still go to Claude, and Claude's tool result says the repository is not
available. A banner above the input (like the one for a failed setup at session start) offers
Retry or "Run setup again", "Use anyway" (held only) and Remove, which removes the clone with
the usual safe removal and forgets the repository
(`POST /api/sessions/:id/repositories/:repositoryId/addition/retry|accept|remove`). An addition
cut off by a server stop is rolled back on the next start and marked failed. Removing a
repository Claude works in is not supported.

`GET /api/repositories` lists each repository with its session clones from the database and
from `sessions/<slug>/<owner>/<repo>` on disk. Clones without a session are marked orphaned,
clones a session expects but that are gone are marked missing; clones of unregistered
repositories and unused scratch directories are listed as stray. Removing a session clone
(`GitService.removeSessionClone`) is used by autoclose (see [PR automation](#pr-automation));
fast-forwarding a local project is the cleanup's "merge". Leftovers are listed with what they
hold and removed on the Workspace cleanup page (see [Managing sessions](#managing-sessions)).

Repositories registered from GitHub are cloned and fetched with the owner's GitHub token (see
[GitHub](#github)). Repositories registered by clone URL use whatever git credentials the
API's environment has (in the container the user's SSH keys in `~/.ssh` and the system's
git configuration; the API's own `API_GIT_CONFIG_GLOBAL` replaces `~/.gitconfig`, so the
user's credential helpers such as `gh auth setup-git` do not apply to mirrors), so public HTTPS URLs and local paths work out of the
box. Clone URLs are validated (https, ssh, scp-like `git@host:owner/repo` or an
absolute local path; no credentials in the URL, no other transports); git always runs with
argument arrays and `--` before user values, without prompts and without repository hooks.

### Several pull requests at once

A session can work on several pull requests of one repository in parallel, each in a clone of
its own: Claude calls the tool `add_branch` (`repository` as `owner/name`, optional when the
session has one repository; optional `base_branch`, default the base of the repository's first
clone; `reason`, shown in the history). It never asks (the owner's decision: it only clones a
repository the session has already; pushes and pull requests ask as before) and is offered
to every process like `add_repository` (a repository may come later); it refuses repositories
the session does not have and local projects without remote (their branches never become pull
requests). The new clone is an addition like the ones above (fetch, clone from the freshly
fetched mirror, setup script, given to the running process), on a numbered branch
`claude/<slug>-2`, `-3`, … (no content in branch names) at
`sessions/<slug>/<owner>/<name>-2`. The number is the lowest one no clone of the session has
or had (removed ones included, as their branch may still be a pull request's head); a clone
that could not be made is forgotten at once (nothing is on disk, Claude is told and may try
again), so its number is free again. Only an addition still being prepared stands in the way
of another. Claude also uses it for the next pull request after one was merged, instead of
rewriting the session branch.

Each clone is a directory with its own branch, so the per-directory logic is unchanged (push,
session diff, PR automation, CI waiting, cleanup). Where a clone is found by repository, the
branch decides (`apps/api/src/app/sessions/session-clones.ts`): a pull request belongs to the
clone on its head branch; the routes per clone (push, create PR, clone loss, discard, addition
actions, file diff) take `?branch=` (the web app always sends it), required when the session
has several current clones of the repository (400 naming the branches otherwise; removed
further branches do not count); `create_pull_request` takes `branch` likewise (its approval
shows the head branch, nothing when the call names none and there are several). Tools that name a pull request by number find the clone
through it. The git panel shows each clone with its branch and its own pull requests. A
session has at most 10 clones in all.

When the pull request of a clone is merged or closed, no other open pull request comes from
it and the session has another directory Claude works in (the session's last one always
stays), the clone is removed once the
session's turn is over (as autoclose waits), unless it has work that is not on GitHub (the same
check as autoclose's): the history notes "removed the clone of … on …" or, with a warning,
that it was kept and why (also when a turn started while it was checked). The removed clone
is `retired` (`addition_state`): it does not keep the session from being continued, is not
given to Claude Code any more (an idle process is closed so that the next one starts without
it), and is not listed in the session diff; Claude is told with its next message. When it is
Claude Code's working directory, the app first switches to another (another clone of the
repository, else the first directory left) and tells Claude so. Its pull requests stay listed
under the repository's first clone left, with their branch, or, when no clone of the
repository is left, in a group of their own (repository name, branch). Dev servers and
previews are not tracked per directory, so ones started in the clone keep running (the note
asks Claude to stop them). Database:
`session_directories` is unique per session, repository and branch (migration
`0018_session_branches`).

### Switching the working directory

Claude Code reads `CLAUDE.md`, settings, hooks, skills and slash commands of its working
directory; the other clones are additional directories. Claude makes another clone the working
directory with the tool `switch_directory` (`repository`, optional with one repository;
`branch`, needed when the repository has several clones), e.g. when the work goes on mainly in
a clone from `add_branch`. It never asks (it only restarts Claude Code in a directory of the
session). The choice is stored at once (`sessions.working_directory`, the directory's
position, migration `0019_working_directory`; `null`: the first directory) and applies once
the process can restart: it is closed as soon as no turn runs and nothing keeps it
(background tasks, Claude's own wait with `set_waiting_state` `work`, previews of its dev
servers would end with it), so when the turn ends, at once while idle, or after the
background work (`restartPending`); the next message starts Claude Code in the new
directory, resuming the same conversation (`resume` with the session's ID). A process that
starts for another reason (e.g. after a crash) has the new directory already. The
auto-memory follows the working directory's repository, `@` mentions are relative to it, and
the session details and git panel mark it ("working directory").

Claude Code keeps the transcript in the project folder of the directory it started the session
in and finds it by ID from any working directory (tested with Claude Code 2.1.322, also the
Agent SDK's bundled one): it goes on writing there and records the current `cwd` per entry, so
nothing is copied. The app reads it from the first directory's project folder
(`transcriptDirectory`), and only for a session whose working directory was switched also from
any other project folder; deleting a session removes Claude Code's files by ID across all of
them.

Every clone is removed after its pull request (see above; the owner's decision: also a
repository's only clone, e.g. the session's first or one added with `add_repository`; the
rule is `retiresAfterPullRequest` in `apps/api/src/app/sessions/session-clones.ts`), as long
as another directory Claude works in remains. When it is the working directory, the app
switches away first; while the process must stay for background work or previews, the close
stays unhandled until it is free. If removing the files fails, the clone stays the working
directory and Claude is told nothing. Closes that earlier versions left unrecorded count as
handled (migration `0020_record_old_closes`, except those autoclose still has to handle), so
the first poll after the update removes no clones of older sessions.

### Isolation and concurrency

Several sessions may work in the same repository at the same time without seeing each other:

- **Nothing is shared but immutable objects.** Each session clone has its own refs, stash,
  tags, config, hooks, index and working tree; a stash, tag, config change, hook, branch
  operation, `git gc --prune=now` or `git worktree add` in one session leaves the other
  sessions and the mirror byte-for-byte unchanged (tested with real repositories). Object
  files are never modified in place by git, so hardlinks are safe; deleting a clone or
  garbage-collecting the mirror leaves the other copies intact.
- **The mirror is only written by the API.** Writes to one mirror (clone, fetch, creating a
  session clone from it, fast-forwarding a local project) run one at a time in the API;
  mirrors of different repositories do not wait for each other, and sessions started at the
  same time share one fetch.
- **Limits:** pushes from a session go to the remote (or, for a local project, to its mirror,
  where only fast-forwards are accepted), so a session can still push to a branch others use;
  the session instructions ask to push only the session branch unless the user asks for more.
  The
  serialization is per API process; two API instances on the same workspace are not
  supported. Joining a running fetch can miss a commit pushed after that fetch started.
- **Auto-memory is per repository**, not per session clone: Claude Code would keep it per
  working directory; the app sets `autoMemoryDirectory` to `MEMORY_DIR/<repository id>` of the
  working directory's repository
  (outside the clones), so all sessions of a repository share one memory, also after a local
  project was put on GitHub. Scratch sessions keep Claude Code's default.

## GitHub

The app works on GitHub as the owner: with the `gh` login of the user the API runs as, the
same login `gh` and git use in a terminal of that user and in sessions. With `GITHUB=off`
it starts without GitHub and works with local projects and
repositories registered by clone URL; the Settings page then says that GitHub is off.

### Configuration

| Setting  | How                                                                              |
| -------- | -------------------------------------------------------------------------------- |
| On / off | `GITHUB=on` (default) or `off`                                                   |
| `gh`     | `GH_EXECUTABLE`, default `gh` on the `PATH` (image: `/usr/bin/gh`)               |
| Login    | Settings page (Log in to GitHub), or `gh auth login` as the user the API runs as |

The API reads the token with `gh auth token --hostname github.com` (no prompts, 15 s timeout)
and reuses it for five minutes, so a `gh auth login` or `gh auth refresh` takes effect within
that time (at once with the Settings page's Refresh). The token is never written to the
database, logs or the configuration; it is given to git only through the environment of one
command (`GIT_CONFIG_*`), never through arguments, git config, remote URLs. It is not a secret
from sessions: they run as the same user and can run `gh auth token` themselves.

Everything the app does on GitHub uses that token: clone, fetch and push of mirrors, creating,
reading and merging pull requests, replies on review threads, the PR automation's reads,
issues and pull requests for `#123` references, the repository list and creating
repositories. The token needs the scopes `repo` (private repositories, pull requests,
merges), `workflow` (pushing commits that change `.github/workflows`) and `read:org`
(listing the organizations); `gh auth login` asks for the first and the last by default.
Fine-grained tokens report no scopes, so nothing is reported missing for them.

`GET /api/github/status` (the Settings page; its Refresh reads GitHub again with
`?refresh=1`, past the short caches) gives the login, the number of repositories it can
access, its organizations, the scopes the token lacks and problems such as `gh` not being
logged in.

The Settings page logs in itself (`POST /api/github/login`, polled with `GET`, cancelled with
`DELETE`): the API runs `gh auth login --web --insecure-storage` as its user with the scopes
above and `admin:public_key` (for adding the SSH key), shows the one-time code and the link to
`https://github.com/login/device`, and once the code was entered there runs
`gh auth setup-git`, so that git in sessions uses the login for HTTPS. The code is valid for
15 minutes; one login runs at a time. A new login of the same account replaces its token, also to add missing
scopes; another account becomes `gh`'s active one.

### SSH key

The Settings page shows the SSH key of the user the API runs as (`~/.ssh/id_ed25519`, the one
`ssh` and git in sessions use by default) with its public key to copy onto devices
(`GET /api/ssh-key`), creates it when there is none (`POST /api/ssh-key`: ed25519 without a
passphrase; an existing key is never replaced) and adds it to the owner's GitHub account
(`POST /api/ssh-key/github`: `gh ssh-key add` as an authentication key, and GitHub's
published host keys from `GET /meta` into `~/.ssh/known_hosts`, so that the first
`git clone git@github.com:…` over port 22 asks nothing; the button stays until
`known_hosts` knows github.com, also for a key added on github.com by hand). Whether GitHub
has the key is read with
`gh api user/keys`, which needs `admin:public_key` (or `read:public_key`): the Settings
page's GitHub login asks for it.
At startup the API logs as whom it works on GitHub, or why it cannot, and warns about missing
scopes; it starts either way.

### Repositories

`GET /api/github/repositories?query=&page=&perPage=&unregistered=` lists every repository the owner can
access (`GET /user/repos` with `affiliation=owner,collaborator,organization_member`: their
own, as collaborator and through their organizations; searchable, paginated, cached for a
minute; `unregistered=true` leaves out the registered ones before paginating). The repository field of the new-session form (and of "Add repository" in the session
details) is one searchable list: the registered repositories and local projects first, then
the owner's other GitHub repositories; whether one is registered already does not matter.
Choosing one that is not, there or on the Repositories page, registers it
(`POST /api/repositories` with `githubRepositoryId`, idempotent) and clones its mirror; later
sessions only fetch.

The client is plain `fetch` (`apps/api/src/app/github`): it follows `Link` pagination, waits
out short rate limits and reports longer ones with the time to retry, and reports GitHub as
unreachable after one retry. A session on a repository that is cloned already still starts
when GitHub is unreachable, from the last fetched state, with a warning.

### Identity on GitHub

Since the app acts as the owner, everything it does on GitHub carries the owner's login:
pull requests it creates, merges, and Claude's replies on review threads. Everything the app
posts itself (e.g. the replies of `reply_to_review_thread`) ends with the invisible marker
`<!-- claude-remote-manager -->`. The PR automation does not count the app's own comments nor
Claude's: comments with the marker, and comments by the owner's login written while a turn of
the pull request's session ran (until 30 s after it ended; turn times are kept in
`session_turns`), e.g. with `gh`. They start no autofix run and block no automerge; Claude
sees them in its next turn anyway. Comments the owner writes outside turns count as before
(write access). Resolving review threads after a reply (see
[Push and pull requests](#push-and-pull-requests)) skips only the app's marked replies.

### Commit identity

Commits in session clones are made as the user, not as the app: the git author name and email
come from the API's environment (`CRM_GIT_AUTHOR_NAME`, `CRM_GIT_AUTHOR_EMAIL`, both or
neither; an invalid value stops the start) and are shown read-only on the Settings page
(`GET /api/settings`). They are written into every session clone (`user.name`, `user.email`,
`user.useConfigOnly`); at startup, before sessions resume, every existing clone with another
identity gets the current one. While they are not set, sessions with repositories and new
local projects are refused with a message naming the variables; a clone whose identity was
cleared cannot commit at all (git's global identity is hidden). Scratch sessions need none.

### Push and pull requests

Both work two ways:

1. **By button** (session view, per repository): "Push" pushes the session branch (no force,
   set as upstream); "Create PR" creates a pull request with title, description, base branch
   and draft flag, pushing first when GitHub lacks the latest commit. The click is the user's
   approval. Repositories registered from GitHub push with the owner's GitHub token (see
   [GitHub](#github)), those registered by clone URL with the server's own credentials;
   local projects have no remote (put them on GitHub first).
2. **By Claude**: `git push` runs with the credentials of the user the sessions run as, like
   in a terminal: the user's git configuration (`~/.gitconfig`),
   credential helpers such as `gh auth setup-git`, SSH keys and agents. `origin` of a clone of
   a GitHub repository is its HTTPS clone URL, so the user's helper for `https://github.com`
   applies (or a URL rewrite such as `url."git@github.com:".insteadOf` in their configuration).
   The app sets no credential helper in clones. Pull
   requests come from the tool `create_pull_request` (repository, title, body, base branch,
   draft), which never pushes and makes the pull request with the owner's token, so the session
   shows it and the PR automation follows it. Claude may use `gh` as well. Review threads of
   the session's own pull requests (`record.pullRequests`)
   are answered with the tool `reply_to_review_thread` (repository, pull request, the REST ID
   of any review comment of the thread, a Markdown reply and/or `resolve`): the API posts
   the reply (`POST /repos/{owner}/{repo}/pulls/{number}/comments/{id}/replies`) and
   resolves the thread (GraphQL `resolveReviewThread`, the thread found through
   `reviewThreads` by the comment's `databaseId`) with the owner's token; the reply ends with
   the app's marker (see [Identity on GitHub](#identity-on-github)). Other pull requests are
   refused. It asks as the
   permission mode says (the dialog shows the pull request, the comment, the reply and
   whether it resolves); during an Autofix run replies run unasked, resolving only after a
   push in this run since the thread's last comment (see Autofix runs above). Pull requests
   of the session are merged with the tool `merge_pull_request` (repository, pull request,
   optional `method`): the API merges exactly the head commit (`PUT .../pulls/{number}/merge`
   with `sha`; without `method` rebase, else squash, else a merge commit, as automerge does)
   with the owner's token, and records the merge at once. Where the
   base branch requires a merge queue it adds the pull request to the queue instead and says
   so (see [Automerge](#automerge), merge queues); `method` does not apply then. Other pull
   requests are refused. It asks as the permission mode says (the dialog shows the pull
   request and the method). When automerge is on for the pull request, a PreToolUse hook lets
   it run unasked (before the mode and rules) if the pull request is ready as automerge sees
   it, read fresh from GitHub: open, no draft, automerge not paused, all checks of the head
   commit passed (at least one reported), nobody who counts requests changes, no new reviews
   or comments since the last autofix run, no unresolved review thread; it then merges
   exactly the head commit it checked, after checking once more right before merging (no
   change request, thread or pause since, the same head). Not in `plan` mode; a check that
   takes longer than a minute leaves the call to the mode. Feedback already handed to a running
   Autofix run no longer blocks it, as for the app's own automerge after the run. Autoclose
   after a merge (also one on GitHub) waits until the session's turn is over (not while an
   approval waits), so Claude's own merge does not end the turn it runs in; the close stays
   unhandled until then (`close_handled_at`), and the first poll after a restart picks up
   such closes.

**CI checks**: every open pull request of a session shows the checks of its head commit
(check runs and commit statuses), with or without PR automation: one line with the overall
state and counts ("Checks: 1 failed, 2 running, 5 passed") that opens the list of single
checks (state, name, link to the details), failed first, then running. The API stores them
per pull request (`PullRequestDto.checks`) and reads them when a pull request is created or
read with a new head commit or after a push (debounced, skipped when the PR automation read
them meanwhile), with the PR automation's own reads, and
every 30 s for sessions an active client shows: running checks for an hour after the commit's
checks were first read, a commit without checks for 5 minutes, otherwise every 5 minutes.
Neither check changes nor re-reading an unchanged pull request move the session up the list.

Approval: both are tool uses like any other; whether they ask depends on the session's
permission mode and rules (see [Approval requests](#approval-requests)): `default` asks for
each, "allow for this session" can cover them, `auto` lets the classifier decide,
`bypassPermissions` runs them without asking, also during an Autofix run.

When Claude Code asks, the approval request carries, for every `git push` in a Bash command,
what it would update (`gitPushes`: remote, destinations, force, deletes, all branches or tags,
and whether it pushes only the session branch, with warnings otherwise;
`apps/api/src/app/agent/git-push-analysis.ts`), so the approval dialog can warn: the user's
credentials can write the whole repository, including e.g. `git push origin HEAD:main`. After
a `git push` of Claude's finished (asked or not), the app records what reached the remote from
the clone's remote-tracking branch.

Sessions are not separated from each other or from the app: they run as one user, so a
process of one session can read another session's clones, the database and the app's
secrets. Claude Code asks before reading outside the session's directories in the modes that
ask.

### Local projects on GitHub

"Put on GitHub" (`POST /api/repositories/:id/github`) creates a repository and pushes the
project's branches and tags there, or attaches an existing empty repository the owner can
access. It creates the repository as the owner, in their personal account
(`POST /user/repos`) or in one of their organizations (`POST /orgs/{org}/repos`); the form
offers both.

A new project can also start on GitHub: with "Create a repository on GitHub" (new-session form,
"Add repository" of a session, Repositories page) the owner picks their account or an
organization and the visibility (default: private). `newProject` of `POST /api/sessions` and
`projectName` of `POST /api/repositories` take it as `github: { owner, private? }`. GitHub
creates the repository with a README (`auto_init`), so it has a default branch; the app
registers it like any GitHub repository (`<owner>/<project>`, no local project) and clones it.
If GitHub refuses, nothing is registered and no session starts. If only the clone fails, the
repository stays registered with the error and is cloned on next use.

## PR automation

Per open pull request of a session the session view (git panel) offers three switches as one
segmented bar (autofix, automerge, review loop), all off by default, and below it only where
things stand: the review loop's round as a badge, a running autofix run with "Stop", the last
run, and what automerge waits for. Autoclose is a switch of the session, in the "Session"
section of its details (`PUT /api/sessions/:id/autoclose`); while it is on, the app follows
all open pull requests of the session, also without autofix
(`apps/api/src/app/pr-automation`).

- **Autofix**: a failed CI check of the pull request's current head commit, or new review
  feedback from someone with write access to the repository, continues the session with what
  failed or what the reviewers wrote. Claude fixes it, commits and pushes the session branch.
  When GitHub reports merge conflicts with the base branch (`mergeable: false`, read with the
  pull request; while GitHub computes it, the last answer for the same head commit stays and
  the app looks again after 10 seconds, up to three times per head commit), a run asks Claude to rebase onto the latest `origin/<base>`, resolve
  the conflicts and push with `git push --force-with-lease` (see
  [git during autofix](#git-during-autofix)); once per head commit,
  with failed checks and feedback of the commit along as context. A commit with merge
  conflicts is never "ready": automerge waits ("merge conflicts with main", shown also while
  the session is busy and whatever the CI's state) instead of trying a merge GitHub would
  refuse. The session view marks such a pull request with a "Conflicts" badge (git panel)
  and "· conflicts" in the session strip, updated whenever the app reads the pull request
  (with autofix it looks again 10 seconds after GitHub was still computing; while it
  computes, the last answer for the same head commit stays).
- **Autoclose** (of the session): when a pull request of the session is merged or closed and
  none is open any more, the session ends, its dev servers stop (`DevServers.stopSession`: its
  previews and the processes behind them) and its clones are removed, except clones with
  work that is not on GitHub. After a merge it first waits for the CI of the merge commit
  (GitHub's `merge_commit_sha`, read with each poll): without any check three minutes
  (`MERGE_CI_START_MS`) after the merge, or once no check failed (not before those three
  minutes, and only after two reads in a row with the same complete checks, so that a check
  starting later is not missed), it closes once the turn is over; while checks run it waits without a limit. When a check fails (also while others still run), the session stays open,
  the owner is notified (`notifyMergeCiFailed`) and Claude is told once the session accepts an
  app message (an ended session is not resumed for it), to fix it in a new pull request; such
  a failure holds autoclose until a merge of the session into the same repository and base
  branch, merged after the failed one, passed its CI after the failure was seen
  (`merge_ci_failed_at`, `merge_ci_settled_at`). A close without merge, or a merge that cannot
  release it (another repository or base branch, merged before the failure, or without a merge commit), while a
  failure holds autoclose (not while it only waits) wakes Claude as without autoclose; the
  clone of a further branch goes after its merge also while autoclose waits, unless Claude
  Code's process must stay in it (background tasks, previews): then it stays until autoclose,
  while the merge is handled at once. Turning autoclose of the
  session off drops the wait (and any failure not yet reported); a merge commit whose CI cannot be
  read (404/422 after `MERGE_CI_START_MS`, or `MAX_MERGE_CI_READ_FAILURES` failed reads in a
  row) counts as without CI,
  with a notice. A close without merge, or a merge without a merge
  commit named, closes right away as before.
- **Automerge** (turns autofix on with it; autofix off turns it off): the app merges the pull
  request itself once it is green, approved and without unresolved review threads; findings
  are worked off by autofix first (see [Automerge](#automerge)).
- **Review loop** (turns automerge and autofix on with it; either off turns it off): for a
  pull request the owner is content with. Independent reviews (see
  [Independent review](#independent-review)) repeat, trigger `loop`. A round reviews only
  the clones of the pull requests whose loop is on (one review for all of them); the
  session's other changes go along as patches marked as context only, with no findings
  expected on them. The reviewer names repository and branch per finding, and each pull
  request counts only the findings on its own clone (plus those it cannot place), with its
  own round, state and clone fingerprint: a finding in another repository does not hold it
  up. Rounds run:
  the first round once the turn is over after switching on, the next one after each turn
  that took up a round's findings and changed the diff. A round with findings above `nit`
  (the reviewer's fourth, lowest severity: rare edge cases and cosmetics) goes to Claude as
  usual with a note to fix and push and not to call `request_review`; a round with at most
  nits satisfies the loop (only if the turn is over and the diff is still the one reviewed
  when it ends; else another round follows the turn): Claude gets the nits to fix the fitting ones, no further round
  follows, and automerge merges once the head commit is ready. Until then automerge waits
  ("review loop round N"), no ready message goes out and `merge_pull_request` asks. Every
  finished review counts as a round, whoever started it. While Claude waits for the owner's
  decision (`request_owner_decision`) the loop starts nothing. It pauses (notification
  "Automerge needs you", kind `loop`) when a turn after a round's findings changed none of
  the loop's clones, when its review failed twice in a row (the first failure is retried at
  once), or when its review was stopped; a finished review (e.g. "Review now") or the
  owner's next message lets it go on. It also pauses when a pull request with findings has
  no reviewable clone after the turn on them (no changes left, its diff cannot be read, or
  no clone matches); only the owner's next message ends that pause ("Review now" too when
  only the diff could not be read; a review that counts for other pull requests keeps it). A loop pull request
  whose clone has no changes takes part in no round. When a round satisfied all its pull
  requests but had findings above `nit` on other changes, the loop reviews again after the
  turn on them if a satisfied clone changed (that pull request goes back to `review`).
  Until the loop has decided after a turn on a round's findings, automerge holds satisfied
  pull requests too (in memory; not across a restart). When a round is due then, satisfied
  pull requests whose clone changed since their round are stored back as `review`, so a
  stopped or failed round does not let them merge unreviewed (all of them when the diff
  cannot be read; the changed ones when the session ends first). A satisfied pull request is
  announced again in later rounds only with nits of its own. The owner's message also restarts a satisfied loop (it reviews
  again after that turn). With the loop satisfied automerge also waits until the session's
  clone of the branch has no uncommitted changes and matches the head commit on GitHub (the
  reviews saw the working tree; the owner is told once per head commit). No auto-review
  ("after every turn") runs while a loop is on; findings count as taken up only once the
  message with them went to Claude (not while queued). A review stopped by a shutdown does
  not count; shortly after startup the loops of idle sessions go on (a round being fixed is
  reviewed again). The loop cannot start for a pull request in the merge queue; "Stop
  autofix" turns it off. Claude switches it too when asked (`set_pr_automation`, below). Logic:
  `ReviewsService.autoReview`/`loopRound` with `reviews/review-loop.ts`; automerge's
  gate: `reviewLoopWaiting` in the PR automation.

Claude switches them too, with the tool `set_pr_automation` (repository, pull request,
`autofix`, `automerge`, `review_loop`, `autoclose`; omitted switches stay): autofix, automerge
and the review loop of the session's own open pull requests, autoclose of the session (whichever pull request is named; alone also
without one, so before the first exists: `setAutocloseByClaude`), as the switches do (`PrAutomationService.setAutomationByClaude`); switches already
as asked are left alone. It asks as the permission mode says (the dialog shows the pull
request and each switch it sets), and the session's history notes each change. It only turns
switches off during an Autofix run (from its message to the end of the turn it started,
also after a reopen), and never turns automerge on while it waits for the owner's decision
(`request_owner_decision`; turning automerge off keeps that wait). Nor does it turn the review
loop on then or while the session's loop pauses (that would lift the pause, which only the
owner's next message does; turning the loop off with automerge keeps its pause, which then
also refuses automerge on, until the owner's message or a round ends it); a loop
already on is not restarted. The loop off while automerge stays on counts as turning on
(automerge would merge without the loop's reviews). Only the Autofix turn is
guarded this way: GitHub's text stays in the conversation, and in later turns (or what Claude
reads with `gh`) the permission mode is the only guard, as for `merge_pull_request`.

### Where events come from

GitHub's state is the source of truth: polling only says _when_ to look. A check (`PrAutomationService.check`) reads the pull request through the API with
the owner's token, stores state and head commit, and acts. Checks of one pull request run one
at a time; one asked for meanwhile runs afterwards; reasons to check one pull request within
15 s cause one check.

- **Polling**: every open pull request with autofix, or of a session with autoclose, is checked every
  `PR_POLL_INTERVAL_SECONDS` (default 120 s; `0` turns polling off), one after another. A
  check costs about six requests
  (pull request, check runs, statuses, reviews, review comments, conversation comments) plus
  permission lookups
  (cached ten minutes) and logs of failed jobs; a rate limit pauses the automation until
  GitHub's reset time. Pull requests without automation are read when their session is
  opened.

### Autofix

- **What counts**: failed check runs (`failure`, `timed_out`, `startup_failure`) and commit
  statuses (`failure`, `error`) of the head commit GitHub reports now; failures of older
  commits are stale and ignored, checks that are queued or running are not failures. Reviews,
  review comments and comments in the pull request's conversation created after autofix was
  turned on (or after the last run), by users
  whose permission on the repository is admin, maintain or write
  (`GET /repos/{owner}/{repo}/collaborators/{user}/permission`), or by a bot listed in
  `PR_TRUSTED_BOTS` (e.g. a reviewer bot; list only dedicated reviewer apps, not
  `github-actions[bot]`, whose text any workflow can write); other bots (Actions, other apps)
  and everybody else never start a run, nor do the app's own and Claude's comments under the
  owner's login (see [Identity on GitHub](#identity-on-github)). Approvals and empty reviews ask for nothing and start
  no run; the text of an approval goes along as context of the next message.
- **Coalescing**: one run handles everything that is current: all failed checks of the head
  commit and all new reviews and comments, also when a review comes with ten comments or both
  arrive together. While other checks of the head commit are still queued or running, failures
  and feedback wait for them (at most 30 minutes after they were first seen), so a reviewer
  bot's comments, posted while its own check still runs, end up in the same run as the
  checks' results. A head commit's failures start at most one run; feedback is new only once.
- **Ready to merge**: once all checks of the head commit have finished with `success`,
  `neutral` or `skipped` (a cancelled check is not passed) and
  the commit is approved (the latest approving or change-requesting review of someone who
  counts as above approves exactly the head commit, and nobody who counts requests changes;
  with automerge on, no approval is needed: at least one check reported and nobody who counts
  requests changes), the app tells the session so in its own words, once per head commit
  (`autofix_ready_sha`). New reviews and comments go along as untrusted context; the message
  asks Claude to address what should be changed, or else to merge with `merge_pull_request`
  if the user asked for that (asked as the session's permission mode says), or to tell the
  user. The last trigger shows as "ready to merge". A check that never
  finishes (a status stuck at `pending`, a job waiting for an environment approval) delays
  feedback by the full 30 minutes and keeps the pull request from being ready. Drafts,
  conflicts or branch protection are not looked at: GitHub may still refuse the merge.
- **Busy sessions**: a run starts only once the session's turn is over: it waits for a
  message, or only for background work (Claude said `work`, its background tasks still run,
  CI of its pull requests), as Claude may be waiting for exactly the run or merge (the
  owner's decision, 2026-12-16). Not while a turn runs, an approval, question or plan waits,
  the usage limit holds it, the first message is held back, an independent review runs, or
  the session is finished or failed. Events meanwhile are not queued: once the turn is
  over, the pull request is checked again and one run covers what is still current then
  (stale CI results are dropped on the way). The owner's own messages are never held back
  by the automation.
- **The run**: a message composed by the app (`origin: 'app'`, shown in the history as "Sent
  by the app · PR automation"): fixed text with the repository, the pull request
  number, the head commit and the session branch, nothing written by others. The failed
  checks (name, conclusion, output title and summary, and for GitHub Actions jobs an excerpt
  of the job's log: colour codes and timestamps removed, from before the first to after the
  last `##[error]` line, at most 150 lines / 12,000 characters, read from at most the last
  256 KiB of the log) and the review feedback (author, state, file and line with the end of
  the diff hunk, each at most 4,000 characters, the latest 50) go as untrusted context
  (`SessionsService.sendMessage` with `untrusted`, see [Untrusted content](#github-references-123)),
  at most 60,000 characters with a note on what was left out.
- **No attempt limit** (the owner's decision, 2026-11-26): autofix starts a run for every new
  trigger (each new failing head commit, new feedback, conflict or queue removal) without
  counting; once per head commit and trigger as described above. The columns of the former
  limit (`autofix_max_attempts`, `autofix_attempts`, `autofix_gave_up_at`) stay unused.
- **Stop autofix** stops the running turn and turns autofix off for that pull request.
- **Several pull requests** (one per repository): switches and runs are per pull
  request; a session runs one autofix run at a time, the others wait until it is idle again.

### Automerge

Automerge works through autofix; turning it on turns autofix on, turning autofix off (also
"Stop autofix") turns it off. Turning it on (again) lifts a hold and retries a refused merge.

- **When it merges**: in a check, once the head commit is ready as above (all checks passed,
  nobody who counts requests changes; no approval needed, the owner's decision; at least one
  check reported, so a fresh push whose checks GitHub does not list yet is not green), no
  failed check or new review or comment waits for a run, the
  pull request is no draft, Claude did not ask for the owner's decision, GitHub did not
  refuse this head commit before, and **no review thread is unresolved** (GraphQL
  `reviewThreads`, as REST has no resolution state; every unresolved thread counts, also
  hints and threads of people without write access; when they cannot be read, nothing is
  merged and the view says so). The session's turn must be over when the merge starts (as
  for runs, see busy sessions)
  (the merge is pinned to the checked commit, so a later push cannot slip in). The app merges
  with `PUT …/pulls/{number}/merge` and `sha` set to the checked head commit (GitHub refuses
  if it moved), trying `rebase`, then `squash`, then `merge` (the next one only when GitHub
  says the method is not allowed or the branch cannot be rebased). The merge is then seen like
  any other: notification "Merged", autoclose if on. The history says how it merged.
- **Findings first**: unresolved threads on a ready head commit go along with the
  ready message (once per head commit, as untrusted context, only those whose author counts),
  which asks Claude to fix every finding, also
  hints, commit and push, then reply on each thread with what changed and resolve it with
  `reply_to_review_thread` (the context gives each review comment and thread its
  `comment-id`); findings it does not fix get a reply with the reason and stay unresolved.
  The reviewer's next review starts the next round.
  The UI shows "Automerge waits: 2 unresolved review threads". Messages to Claude while
  automerge is on say that the app merges and that Claude's own `merge_pull_request` runs
  unasked only once the pull request is ready that way (see
  [Push and pull requests](#push-and-pull-requests)); threads of people the app does not
  trust are left to the owner, without replying to or resolving them.
  After a run ends, the pull request is checked again (nothing left may mean ready). When
  threads stay open that no run works on (Claude left them without asking the owner, or none
  of them is by someone who counts, whose text never reaches Claude), the owner is notified
  once per head commit ("Automerge is stuck").
- **The owner's decision**: when a finding needs the owner (a product or design decision, a
  trade-off, scope, or Claude thinks it is wrong), Claude calls the app's tool
  `request_owner_decision` with its question (offered to sessions with a GitHub clone; never
  asks, also not during an Autofix run, as it only stops a merge). It pauses automerge of the
  session's open pull requests (`automerge_held_at`), notes it in the history, and notifies the
  owner ("Automerge needs you", with the question). The owner's next message in the session
  (`SessionsService.send`, not the app's) lifts the hold; the pull request is checked again
  when that turn ends.
- **Refusals**: refusals that may pass by themselves (409, "Base branch was modified", "not
  mergeable" while GitHub computes mergeability, GitHub unreachable) are retried up to three
  times, two minutes apart. When GitHub still refuses (conflict, branch protection), the head commit and GitHub's reason are stored, the history says so, the owner is
  notified once, and the session's ready message says it was refused. A new head commit, or
  turning automerge off and on, tries again.
- **Merge queues**: where the base branch requires a merge queue (a branch rule or
  ruleset; GitHub refuses the direct merge with 405 "... through the merge queue"), automerge
  and Claude's `merge_pull_request` add the pull request to the queue instead (GraphQL
  `enqueuePullRequest` with `expectedHeadOid` set to the checked head commit; at the end of
  the queue, never `jump`: the owner's decision); the queue's settings decide the method. A
  pull request already in the queue stays where it is. The app stores the queued head commit
  (`merge_queued_sha`), and while it is set reads the entry with each read of the pull
  request (GraphQL `mergeQueueEntry`: place, state, the merge group's commit) and follows the
  pull request by polling even without autofix or autoclose. The view shows "In
  queue #2" and the history notes the enqueue; automerge does nothing more for that head
  commit and the session gets no ready message for it. The queue's merge is seen like any
  other merge (notification, autoclose, wake). When the queue removes it without merging it
  (the latest `RemovedFromMergeQueueEvent` after the enqueue, with GitHub's reason; a removal
  dated by GitHub against the time GitHub gives for the enqueue; a removal not listed yet
  changes nothing until the next read, except after a push, and three reads in a row that find
  it in no queue over at least five minutes count as a removal with an unknown reason): if the head commit
  changed since the app added it (a push), the history only says so and automerge adds the new head commit once it is ready.
  Otherwise, as for failed checks (the owner's decision): with autofix an Autofix run starts
  (trigger `queue`) with the reason in the app's text (only GitHub's enum names,
  in plain words) and the failed checks of the merge group's commit (with job logs) as
  untrusted context; automerge does not add that head commit again (as for a refused merge,
  the next head commit or turning it off and on tries again) and no ready message follows for
  it. Without autofix the history says so and the owner is notified
  ("Removed from merge queue"); without autofix Claude is also woken if it said it goes on by
  itself (after the end of a turn during which the removal came). Adding the same commit again
  (with approval) makes an earlier removal moot.
- **Known limit (decided)**: green checks, no change requests and the resolved threads are
  the gate (approval is not needed), and the owner's own approval counts where reviews are
  required. Sessions run as the owner's user, with the owner's GitHub credentials (`gh`), so
  in any turn (e.g. in `auto` mode, also during an Autofix run) Claude could approve or
  resolve threads as the owner. That Claude must not do so is only an instruction in the app's
  messages, not enforced; this is accepted, the sessions act as the owner. Where that matters,
  leave automerge off. Approvals by
  bots count only when listed in `PR_TRUSTED_BOTS` (never list the app's own bot there). The
  app's own tool for resolving threads, `reply_to_review_thread` (the owner's decision), asks
  outside Autofix runs as the session's permission mode says (`auto` may not ask,
  `bypassPermissions` never does), during them only after a push in the run since the
  thread's last comment, and shows in the history. With git credentials that can write, a
  session can also merge a pull request or push to the default branch directly. The gate
  therefore holds only together with branch protection on GitHub (required reviews and
  checks, no bypass for the app).

### git during autofix

While autofix is on for an open pull request, Claude may stage, commit and push its session
branch without approval: a Bash command that is nothing but `git add`, `git commit` and
`git push` joined with `&&` (optionally `cd <clone> &&` first or `git -C <clone>`), read
strictly (`apps/api/src/app/pr-automation/autofix-git.ts`). The app carries such a command
out itself instead of a shell, step by step, stopping at the first failure like `&&`:

- `git add` (`-A`, `-u`, paths inside the clone; no `-f`, `-p`, pathspec magic, `..` or
  absolute paths) and `git commit` (message with `-m`/`--message`, `-a`, `-q`, `-s`,
  `--amend` only of a commit no remote-tracking branch has, since amending a pushed commit
  would need a force push) run as a session process in that clone, on its session branch.
- `git push` must be last and, by the push analysis, push only the session branch (no force,
  no delete, no tags or `--all`/`--mirror`, remote `origin` or none). The app pushes the
  session branch like the Push button: the commits go into the mirror as a bundle and the API
  pushes `<commit>:refs/heads/<session branch>` without force, with a token that never
  reaches the session. A push alone without directory pushes every autofix clone with new
  commits; `add` and `commit` without `cd`/`-C` are accepted only in a session with a single
  clone (the shell's directory is unknown).
- Anything else in the command (other commands, pipes, `;`, redirections, subshells,
  command substitution or here-documents, unquoted globs, `git -c …`, other git commands or
  options) makes the whole command go to the owner as the permission mode says, as do
  other branches and repositories, force, tags and deletions. When new commits change
  `.github/workflows`, the commit is made but the push is not: Claude is told so, and a
  `git push` of its own then asks the owner (workflows can reach the repository's secrets).
- **Force push in a conflict run.** While a run for merge conflicts goes on (from its message
  to the end of its turn), `git push --force-with-lease` (plain, optionally with
  `--force-if-includes`; no `-f`/`--force`, `+` refspec or lease value) of the session branch
  is accepted too, only for the clones of pull requests in such a run. The app pushes it
  itself with `--force-with-lease=refs/heads/<branch>:<commit>`, the commit being the clone's
  `origin/<branch>` (what Claude last saw on GitHub), and only when the branch contains the
  base branch's commit as GitHub reports it right then (not the clone's `origin/<base>`, which
  the session can set); when its workflow files differ from that commit's (compared as trees,
  so merge commits count too), the push asks. Only while the run's turn really goes on, only
  with `--force-with-lease` itself, and only for the clone's branch (`HEAD` or its name). Outside such a run any force push asks as the permission mode
  says. The rebase itself (`git fetch`, `git rebase`, `git rebase --continue`) follows the
  permission mode like every other command.

**Hooks and configuration.** A commit would normally run the clone's hooks, and `git add` can
run clean filters, fsmonitor or signing programs named in git configuration. These are code
from the clone that Claude itself can write, so running them without approval would let any
command run unapproved. The app therefore runs these commands with hooks off
(`core.hooksPath=/dev/null`, as all its git commands), without global and system
configuration (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`; the user's own
`~/.gitconfig` is Claude's to write), with fsmonitor and commit signing off, and only when the
clone's own configuration holds nothing but what git and the app write there (core basics,
`remote.origin`, `branch.*`, identity); otherwise it asks. Repository
hooks such as linters therefore do not run for autofix commits (`--no-verify` is accepted, as
it changes nothing); CI checks the result.

**What Claude and the owner see.** Claude Code runs only a command that prints the app's
report (`printf … | base64 -d`, failing with exit status 1 when a step failed), so Claude gets
the real output of every step and a failure never looks like success. The history shows the
tool call as "done by the app" or "failed" with what the app did ("Staged; Committed; pushed
… at …"), from a stored `tool.by_app` event that survives reloads and restarts. The chosen
permission mode is never changed by the automation; a session in `auto` or
`bypassPermissions` runs an Autofix run in `default`, and in every mode each call of the run
but reading asks the owner, also where allow rules would let it through (nothing runs without
the owner while Claude works on GitHub content, apart from the git commands above) and returns to its mode
when the run's turn ends; the view says so ("Ask (Autofix run)").

### Merge and close

A merge or close (seen by a check or the refresh when the session is opened) is handled once per pull request: the owner is notified
(`notifyPullRequestClosed`, with what autoclose did), and with autoclose on and no open pull
request left in the session, autoclose ends the session, stops its dev servers and removes
each clone that has nothing that is not on GitHub: no uncommitted (modified, staged,
untracked and not ignored) files, no commits on local branches that no remote-tracking branch
has (the pull request's head on GitHub counts as pushed) and no stash entries. Clones with
such work are kept: the history and the notification say so, and the session view shows
"Autoclose kept the clone of …" with "Delete clone…", which opens a confirmation dialog
listing the files, commits and stash entries that would be lost (read when it opens,
`GET …/clone-loss`), and deletes only after confirmation
(`POST …/discard-clone` with `confirm: true`, finished sessions only). A session whose clones
were removed cannot be resumed.

## Independent review

A second agent reviews a session's changes without knowing the session's conversation, and
its findings go to the session's agent to fix (`apps/api/src/app/reviews`). The reviewer runs
with the engine the settings choose, Claude Code or Codex, whatever the session's own engine.

- **The reviewer with Claude Code** is a Claude Code process of its own that the API starts
  (`AgentRunner.review`, `buildReviewQueryOptions`), as a session process like a session: in
  the session's clones, with only `Read`, `Grep` and `Glob` (the `tools` option, so no other
  tool exists) and no allow rules: reads inside the session's directories need none, and
  `dontAsk` refuses everything else, also reads elsewhere such as the Claude login (checked
  with Claude Code). No MCP servers, claude.ai connectors or hooks (`disableAllHooks`: the
  reviewed changes may have written the project's settings), no transcript
  (`persistSession: false`), the chosen model and effort, and a JSON schema for
  its answer (`outputFormat`). Settings and CLAUDE.md files load as for a session. Its
  prompt is the session diff (`SessionDiffService`: every clone against the merge base with
  its base branch, with uncommitted and untracked files) as patches up to about 400 000
  characters; files beyond that are listed for it to read. Nothing of the conversation goes
  to it.
- **The reviewer with Codex** (`CodexRunner.review`) is a short-lived `codex app-server` as
  a session process with the account's Codex home, in the session's first directory: one
  ephemeral thread (`thread/start` with `ephemeral: true`: no rollout, nothing in the history),
  sandbox `read-only`, approval policy `never` (`approvalsReviewer: 'user'`; a request that
  comes anyway is declined), no dynamic tools, the user's MCP servers disabled (`config/read`,
  then `mcp_servers.<name>.enabled = false`) and no hooks (`features.hooks = false`), the
  reviewer's instructions as developer instructions (after the machine's rules, as for Codex
  sessions; the repository's `CLAUDE.md` is read like an `AGENTS.md`). One turn with the same
  prompt and the answer's JSON schema as `outputSchema`; the thread's last agent message is the
  answer. The model's efforts (`model/list`, `supportedReasoningEfforts`) decide the effort: one
  the model does not offer becomes the next lower it does; the card shows what it ran with
  (also Codex's default model by name). Usage per model from Codex's token usage, as for
  sessions. Cancelling (and the 30 minutes) interrupt the turn and end the process.
  **Difference to Claude Code:** Codex's read-only sandbox forbids writes and the network but
  can read anything the user can (other clones, the accounts' Codex logins), not only
  the session's directories; its instructions tell it to stay in the listed repositories, which
  is not enforced. The thread also runs without the features `apps`, `plugins`,
  `multi_agent`, `goals`, `browser_use`, `computer_use` and `image_generation`
  (`REVIEW_FEATURES`; web search and image viewing stay). The user's MCP servers are disabled
  by name (`config/read` without a working directory); the project's do not load, since the
  project counts as untrusted (disabling a server of a layer that does not load would fail the
  thread's start).
- **How the Codex reviewer stays read-only** (`CodexRunner.review`, `reviewBlocked`,
  `review-commands.ts`): only in Codex's own sandbox. The review runs with Claude Code instead
  (`fallbackFrom: 'codex'` and `fallbackReason` in `review.started`, the card says why) when:
  - **the sandbox cannot start:** Codex's sandbox (bubblewrap) needs unprivileged user
    namespaces, which a hardened system may not allow. `codex sandbox -- true`, run as a
    session process, tells; a success is kept, a failure (also a timeout) is probed again
    after 10 minutes
    (`CodexRunnerConfig.sandboxWorks` overrides the probe). Reason: "Codex's sandbox cannot
    start on this server (it needs unprivileged user namespaces)". A mode without the sandbox
    that let only reading commands through was tried and dropped: the shell, git and Codex's
    own configuration offer too many ways to run code from the repository.
  - **Codex has rules that allow:** `prefix_rule(…, decision="allow")` would let commands run
    past the sandbox and the approval policy. A `*.rules` file in the account's Codex home's
    `rules/` (followed into the base home), the base home's or `/etc/codex/rules/` counts when
    a rule call (`prefix_rule`, `network_rule`, …) has no literal `decision="prompt"` or
    `"forbidden"` (Codex's default decision is `allow`, checked with `codex execpolicy check`;
    a decision from a variable counts too); rules that only ask or forbid do not, and a rules
    directory or file that cannot be read does. The project's `.codex/rules/` does not load
    (the project is untrusted). No temporary `CODEX_HOME` (the login rotates its tokens).

  Both are checked when the review is chosen and again as it starts (`AgentReviewRefused`);
  a review refused as it starts switches to Claude Code: `review.switched` tells the card at
  once, and `review.finished` carries the engine it ran with. The reviewer is chosen before the
  last checks (archived, being prepared, server stopping, a turn started), so nothing launches
  when they change while the probe runs. In the sandbox the thread is `read-only` with `never`, every request
  declined; the repository's own `.codex/config.toml` does not load (the working directory is
  marked `trust_level = "untrusted"` in the thread's configuration), commands get only the
  core environment (`shell_environment_policy`: `inherit = "core"`, nothing `set`), and web
  search answers from the cache (`web_search = "cached"`). Using Codex for reviews needs
  unprivileged user namespaces on the machine (e.g. `kernel.unprivileged_userns_clone=1` resp.
  no AppArmor restriction of them).

- **Settings:** `GET`/`PUT /api/settings/review` (`app_settings` key `review`): the engine
  (default `claude-code`; only engines the server has can be chosen), a model per engine
  (`models`: Claude Code's default `claude-fable-5-2`, Codex's `null` = Codex's own default;
  `PUT` with `model` sets the model of the engine the settings have after the request, `null`
  its default) and the effort (default `high`; the same five levels for both engines, Codex's
  reasoning efforts of the same names), on the Settings page (the engine choice only with more
  than one engine on the server; the model choice shows that engine's models, `GET
/api/models?engine=…`). Settings from before Codex (`model`) are read as Claude Code's model; a
  stored `maxAutoRounds` of the former round limit is ignored. Per session (`PUT
/api/sessions/:id/review-settings`, in the session's details): the review mode
  (`sessions.review_mode`), and an engine, model and effort of its own (`null`: the app's
  default; `sessions.review_engine`, `review_model`, `review_effort`). A session's model belongs
  to its engine: choosing one keeps the engine it was chosen for in `review_engine` (also when
  the app's default engine changes later), and changing the engine resets the model. An engine
  the server does not have (Codex uninstalled) falls back to Claude Code with its model of the
  settings; the run says so (`fallbackFrom` of `review.started`) and its card too.
- **Account:** the reviewer runs with an account of its engine's provider: the session's own
  account when it is one, else the provider's default (`AccountsService.withAccount` with the
  provider); the account counts as in use meanwhile.
- **Starting:** `POST /api/sessions/:id/review` ("Review now" in the session's details) starts
  one at once, also while Claude works; 409 while one runs or when nothing changed.
  `DELETE /api/sessions/:id/review` cancels it; after 30 minutes it fails, and archiving the
  session cancels it. One review per session at a time; it counts as running until its
  findings were delivered.
- **Review mode** per session: `off` (only "Review now"), `claude` (the default: Claude asks
  with the app tool `request_review`) or `turn` (after every turn, see below, and when Claude
  asks). Sessions that had auto-review on became `turn` (migration 0024).
- **Claude's requests:** the tool `request_review` (no approval needed; offered in every
  session, since the mode can change while the process runs) starts a review and returns at
  once. Claude always hears the outcome as the app's message: the findings, or that there were
  none, or that the review failed or was cancelled (so Claude, waiting before its pull
  request, goes on). `claude-md/core.md` tells Claude to ask after a finished, locally
  checked work package, before a pull request or push. The tool refuses while a review runs,
  without changes, for a diff already reviewed (same fingerprint as below), without a
  repository, or with mode `off`.
- **Auto-review** (mode `turn`): when a session's turn is over (it waits for a message, or
  only for what Claude goes on with by itself) and the fingerprint of its diff's content
  (`sessions.reviewed_diff`; not commits or line numbers, so committing or rebasing reviewed
  changes does not count) changed since the last review, a review starts (also once a review
  ends that ran while the turn ended), also after the turns that fix findings.
  There is no round limit (the owner's decision, 2026-11-26): rounds with findings are not
  counted (`sessions.auto_review_rounds` stays unused), and reviews go on until one finds
  nothing or the diff stops changing.
- **Findings** go to Claude right away as the app's message ("An independent review …",
  shown as "Sent by the app · Review"), queued while a turn runs; the findings themselves go
  along as untrusted context (the reviewer read repository content). Without findings Claude
  gets nothing, except for a review it asked for. The history shows a card per review
  (`review.started`, `review.finished`):
  running with Cancel, the findings, the summary, an error, model, effort, duration and
  cost, and the engine when the server has more than one (`review.started.engine`; older
  reviews: Claude Code; `review.finished` adds the model and effort the engine reported when they
  differ, e.g. Codex's default model by name). A review cut off by a server stop shows as interrupted. Findings never go to an
  archived session, and those of a review that started by itself (auto-review or Claude's
  request) not to a session that ended meanwhile (a manual review's resume it).
- **Usage** of the reviewer counts for the session (`usage_records.review_id`, with the
  reviewer's account), but not as the baseline the session's own totals start from.
- While a review runs, or auto-review is about to start one, the PR automation waits: no
  autofix run, no merge (`SessionAutomationHooks.reviewBusy`), and Claude's
  `merge_pull_request` asks as the mode says instead of merging unasked.

## Running in Docker

The app runs as one container image (`Dockerfile`, published as
`ghcr.io/welles/claude-remote-manager` by CI), next to a Docker daemon of its own (`docker:dind`).
It is not a sandbox for the owner: sessions run as the container's user `claude`, the same
user as the API, with passwordless `sudo` inside the container, the owner's `gh` login, the
container's own SSH keys and the home network. The container keeps sessions away from the
server by default (its files, its Docker daemon and containers are not mounted), but it is
no security boundary: the Docker daemon for sessions is privileged, and a container started
there with `--privileged` or host mounts reaches the server's disks and kernel. The session
instructions tell Claude not to do that unasked. The app
adds the session management, per-session clones, PR automation, notifications, previews and
the mobile UI.

### Compose example

```yaml
services:
  claude_remote_manager:
    image: ghcr.io/welles/claude-remote-manager:latest
    environment:
      TZ: Europe/Berlin
      AUTH_MODE: cloudflare-access
      CF_ACCESS_TEAM_DOMAIN: example.cloudflareaccess.com
      CF_ACCESS_AUD: <audience tag>
      ALLOWED_HOSTS: crm.example.com
      PUBLIC_URL: https://crm.example.com
      CRM_GIT_AUTHOR_NAME: Jane Doe
      CRM_GIT_AUTHOR_EMAIL: jane@example.com
      CHROME_BRIDGE: 'on'
      DOCKER_HOST: unix:///run/dind/docker.sock
    extra_hosts:
      # The server itself, e.g. for SSH from a session
      - host.docker.internal:host-gateway
    devices:
      # Optional: virtual machines in sessions (e.g. an Android emulator)
      - /dev/kvm
    security_opt:
      # User namespaces for Codex's sandbox (the Codex reviewer); Docker's
      # default seccomp profile forbids them
      - seccomp=unconfined
    ports:
      # Loopback only: the tunnel (cloudflared on the host) reaches it here
      - 127.0.0.1:8080:8080/tcp
    volumes:
      - ./data:/data:rw
      - ./home:/home/claude:rw
      - ./nix:/nix:rw
      - dind-run:/run/dind:rw
    depends_on:
      docker:
        condition: service_healthy

  # Docker for sessions: a daemon of their own, not the server's.
  docker:
    image: docker:29-dind
    privileged: true
    environment:
      DOCKER_TLS_CERTDIR: ''
    # A Unix socket for the app's user (GID 1000) only, no TCP: containers
    # this daemon runs cannot reach it. `dockerd` named explicitly: given
    # only options, the image's entrypoint adds tcp://0.0.0.0:2375
    command: ['dockerd', '--host=unix:///run/dind/docker.sock', '--group=1000']
    healthcheck:
      test: ['CMD', 'docker', '-H', 'unix:///run/dind/docker.sock', 'info']
    volumes:
      - ./docker:/var/lib/docker:rw
      - dind-run:/run/dind:rw
      # The same paths as in the app's container, so that bind mounts of
      # session directories work
      - ./data:/data:rw
      - ./home:/home/claude:rw

volumes:
  dind-run:
```

The daemon listens only on a Unix socket in a volume the two containers share, owned by the
app's group: not on TCP, where every container it runs could reach it over its bridge. Put
`/var/lib/docker` on a file system that suits overlay2 and is not snapshotted (image layers
churn); `docker info` in the app's container shows the storage driver.

Containers on that daemon run as root by default; files they write into bind-mounted session
directories belong to root, and the API (as `claude`) cannot remove them when a session
ends. Sessions are told to run containers with `--user` or to `sudo chown` what they wrote.

### Volumes

- `/data`: `db/` (SQLite, `files/`, VAPID keys), `git/gitconfig` (the API's git on mirrors),
  `memory/`, `workspace/` (`repos/` mirrors, `sessions/` clones, `scratch/`; one file system).
- `/home/claude`: the user's home: `~/.claude` (Claude Code's login, further accounts in
  `crm-accounts/`), `~/.codex`, `~/.ssh`, `~/.config/gh` (gh's login), `~/.gitconfig`.
- `/nix`: the Nix store, the image's Nix (profile `default`, set by the entrypoint) and the
  user's own profile (`~/.nix-profile` points there; `nix profile add` installs into it).

The entrypoint starts as root, gives the three volumes to `claude` where their top directory
has another owner (first start on empty bind mounts), seeds an empty `/nix` from the image
(Docker does not copy image content into bind mounts) or adds the image's Nix to an older one,
links `~/.nix-profile`, and then runs the API as `claude`. Everything outside the volumes
(`sudo apt install …`) is gone with the next image.

### Setting it up

All in the web app's Settings page; no shell needed:

1. **Claude**: Accounts → log in the main account (and further ones). Claude in Chrome needs
   these subscription logins; a `claude setup-token` token keeps it off.
2. **GitHub**: Log in to GitHub, then enter the shown code on GitHub's page; the login has the
   scopes the app needs and git in sessions uses it for HTTPS.
3. **SSH**: Create SSH key, Add to GitHub, and copy the public key onto the devices sessions
   should reach. Keys only some sessions need (e.g. for the server itself) go into the
   [secrets](#secrets) instead; sessions ask for them.

The same works in a shell as `claude` (`docker exec -it -u claude <container> bash`):
`claude` and `/login`, `gh auth login --insecure-storage` and `gh auth setup-git`,
`ssh-keygen -t ed25519`.

### Claude in Chrome

With `CHROME_BRIDGE=on` every Claude Code session runs with `--chrome` and finds a Chrome
through Anthropic's bridge: one on another machine whose Claude in Chrome extension is signed
in to the same claude.ai account as the session's account. The app starts no Chrome and has
no desktop of its own in the container (no Desktop page; `DESKTOP_DISPLAY` and
`DESKTOP_CHROME` belong to a machine with a desktop, and `DESKTOP_CHROME` excludes
`CHROME_BRIDGE`). Without a
connected browser the session runs as usual and Claude says that Chrome is not reachable.

The session details show a section "Claude in Chrome" (information only, the app does not
pick a browser): the browsers connected to the account the session's process runs with, as
the latest `list_connected_browsers` of any session of that account reported them ("as of"),
and the one this session uses ("in use"; "used last" when an earlier process of the session
used it). The app reads this from the sessions' tool calls; it does not ask the bridge itself.
Without a list it shows the browser Claude Code remembers for the account (`chromeExtension`
in its `.claude.json`). A tap on a device ID copies it. `GET /api/chrome` returns the browsers
per account; changes come as `chrome.browsers` frames over the WebSocket.

### The sessions' environment

Sessions get the container's environment without the app's own configuration (`NODE_ENV`,
`PORT`, the data directories, `GH_EXECUTABLE`, `WEB_ROOT`, the app's secrets `CRM_SECRET_*`,
…): `HOME=/home/claude`, `PATH` with `~/.nix-profile/bin` and the image's Nix first, `LANG`, `TZ`, the CA bundle
(`SSL_CERT_FILE`, `NIX_SSL_CERT_FILE`), `DISABLE_AUTOUPDATER` and `DOCKER_HOST`. Claude Code
and git use `~/.claude` and `~/.gitconfig`; the API's own git commands on mirrors use the
owner's GitHub token (from `gh auth token`) and `/data/git/gitconfig`, so the user's URL
rewrites or signing settings do not change them.

Session instructions: `claude-md/container.md` (this container: paths, sudo, Docker, what a
session may do) followed by `claude-md/core.md` (the shared part), in
`/etc/claude-remote-manager/CLAUDE.md` and appended to Claude Code's system prompt of every
session (`SESSION_INSTRUCTIONS_FILE`), on top of the user's own `CLAUDE.md` files. A
deployment adds its own part (the server, its network, where published Docker ports are) with
`EXTRA_INSTRUCTIONS_FILE`: the entrypoint appends that file to the image's and points
`SESSION_INSTRUCTIONS_FILE` at the result, `/var/lib/claude-remote-manager/instructions.md`.

Run `docker exec` as `-u claude`: as root, `nix`, `claude`, `gh` or `ssh-keygen` leave
root-owned files in `/nix` or the home volume that the app's user cannot change. A
`docker exec` shell has the app's environment, not a session's (`NODE_ENV=production`, so
`npm ci` there skips devDependencies).

Requests from processes the API started (sessions, their tools and dev servers) are refused
by the API (see [Authentication](#authentication)), also inside the container. There is no
systemd cgroup: only the process tree counts, so a process that left it (a double fork that
ends up under `tini`) is not recognised. Containers
sessions start on the Docker daemon are other machines to the API: they need an Access token
like any client.

### Updating

A new image (CI pushes `sha-<commit>`, `main` and `latest` after a green run on `main`) and
`docker compose up -d`: the container restarts, which ends the Claude Code processes of all
sessions (they resume with the next message); database migrations run at startup. There is
no migration from the earlier NixOS service: start with empty volumes (the owner's decision,
2026-12-14 and 2026-12-17).

### Checks

`docker/smoke-test.sh <image>` (also in CI) starts the image with throwaway volumes and checks
the health check, that the API runs as `claude`, passwordless `sudo`, the Nix profile in
`/nix`, the tools (`claude`, `codex`, `gh`, `git`, `ssh`, `docker` with Buildx and Compose,
`rg`, `jq`) and a writable workspace. Not covered: a real Claude login and turn, Cloudflare
Access in front, the Docker daemon (tested by hand with the example above), Claude in Chrome,
GitHub.
