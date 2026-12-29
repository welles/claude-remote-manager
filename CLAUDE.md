# Working on Claude Remote Manager

Instructions for Claude sessions working on this repository. What the app is and how it works:
`README.md`; the specification (German): `docs/specification.md`; what the Claude review checks:
`.github/review-instructions.md`.

## The owner

- Reply in German; code, comments, commits and docs are English (the specification German).
- Ask in chat when something is unclear or missing instead of guessing, even if it stalls the
  work. Product decisions are the owner's; record them in the specification as
  "Umsetzung (entschieden)".

## Workflow

- Every change goes through a pull request on a branch; never commit to `main` directly.
- Compact English conventional commits (`feat:`, `fix(api):`, `docs:`, …).
- After each implementation package, a **separate Opus agent reviews it** (read-only, given
  the commit and what to look at, not your conclusions); implement its recommendations, then
  open the PR.
- The central Claude reviewer runs on every PR (`.github/workflows/claude-review.yml`); address
  its findings, reply on the thread with what changed, resolve it.
- Merge (squash) only when the owner said so and review and all checks are green.
- Exception (owner's decision 2026-12-22): the engine update PRs of `update-engines.yml`
  (branches `deps/engine-*`, label `engine-automerge`) get no Claude review and are merged
  automatically on green CI (README "Engine updates"); a fix you push to such a PR takes it out
  of automerge and gets it reviewed (label `claude-review`, every push). New major versions are
  reviewed and merged by hand. Do not name your own branches
  `deps/engine-*`.
- Before a PR: `npx nx run-many -t lint test build -p api web shared-types`; for changes to
  the image (`Dockerfile`, `docker/`, `claude-md/`) also `docker build` and
  `docker/smoke-test.sh <image>`.

## Rules

- Database migrations under `apps/api/src/app/db/migrations` are published: never change one,
  only add.
- Never read, print or copy a secret (GitHub tokens, sops, age keys, tofu state); never put
  the owner's name or email into files.
- Real GitHub actions (pushes, PRs, issues) for testing only on `welles/crm-playground`.
- Real Claude requests for testing sparingly, with the smallest model, a minimal environment
  (`env -i`) and never this repository as working directory.
- Never use or delete the default data locations (`data/db`, `~/.local/share/claude-remote-manager`)
  or a running deployment's data directory; local runs use temporary directories.
- No host-wide Docker or Nix cleanup; no deploying, `nh` or SSH to the owner's machines.

## Deployment

- Runs as the container image (`Dockerfile`, `ghcr.io/welles/claude-remote-manager`) in the
  Docker Compose stack `claude_remote_manager` on the owner's home server, next to a `docker:dind`
  daemon for sessions, behind a Cloudflare Tunnel and Access. One user `claude` runs the API and
  the sessions, with `sudo` inside the container; the container keeps sessions away from the
  server but is no security boundary (privileged dind). The stack is
  in the private repository `welles/nixos-config` (`modules/stacks/`); after a green CI run on
  `main` its workflow sets the new image tag, and the owner deploys. Changes to the API's
  environment or the volumes need a matching nixos-config PR merged together.
- Since 2026-12-17 there is no NixOS module or Nix package any more (back from the devbox to
  a container); see the specification's "Container auf dem Heimserver".

## State (2026-12-20)

- Specification steps 1–11 are done and deployed; since then: `auto` and `bypassPermissions`
  modes, sessions without sandbox, `/` autocomplete for slash commands, the file browser;
  since 2026-11-20 Autofix runs in the chosen mode (no lock), automerge needs no approval, and
  Claude merges with the app tool `merge_pull_request`.
- Since 2026-11-27: several Claude and ChatGPT accounts (login in the UI, chosen per session),
  automatic switch to another account at the usage limit that continues the turn; an
  engine-neutral core with Codex (bundled, pinned `@openai/codex`, ChatGPT accounts) as an
  equal engine next to Claude Code; independent reviews with Claude Code or Codex (Codex only
  in its read-only sandbox, which needs user namespaces, else Claude Code).
- Since 2026-12-14: back to the devbox; the CRM is a web GUI for plain Claude Code and Codex
  there and restricts neither (SSH, `sudo`, `gh` with the owner's rights). The container path
  is removed; GitHub works through the owner's `gh` login (polling only; the app's own
  comments carry a marker, the owner's comments during a turn do not count); no
  Claude/Codex attribution in commits and PRs; looser session rules in `claude-md/`.
- Since 2026-12-15: notifications only over Web Push (the second channel is removed).
- Since 2026-12-17: the Desktop page (an X desktop over VNC, window list) and Claude in
  Chrome for every Claude Code session; the same day the app moved into a container on the
  home server (one user with `sudo`, a `docker:dind` daemon for sessions, Claude in Chrome
  through the bridge with `CHROME_BRIDGE=on`, no Desktop page there).
- Since 2026-12-18: setup entirely in the web UI (GitHub login with `gh auth login --web` and
  `gh auth setup-git`, the SSH key: create, show, add to GitHub).
- Since 2026-12-20: environments are removed; secrets instead (page Secrets, app tools
  `list_secrets` and `read_secret`, which asks the owner every time or once for the session and
  gives the value as a file).
- Since 2026-12-22: the Claude Agent SDK and Codex are updated weekly or by hand by
  `update-engines.yml` and merged on green CI (secret `ENGINE_UPDATE_TOKEN`, a fine-grained token
  that expires).
- Since 2026-12-23: secrets of a single session (`request_secret`: the owner enters a value;
  `hand_over_secret`: Claude gives the owner a file's content to copy), lost with the session
  after a warning, or kept as app-wide secrets.
- Since 2026-12-24: a secret can be deleted once every session that received it is archived; its value
  is first replaced by `***` for good in their transcripts and stored events.
- Since 2026-12-29: Remote Control sessions of the Claude accounts (list, read along, send
  messages; undocumented Anthropic interface, off by default, nothing stored). Later: answer
  approvals, interrupt, notifications.
- Deferred by the owner: **Rewind** (undo a turn with its file changes).
- Open: previews of dev servers are built but off (no preview domain yet; a
  wildcard two labels below the app's domain needs Cloudflare's Advanced Certificate, or a
  separate domain); `/` autocomplete in the new-session form; whether a failed setup script of
  an added repository should notify; a real test with ChatGPT accounts; Codex threads started
  before an app update do not get app tools added later.
