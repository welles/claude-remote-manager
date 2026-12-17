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
- Before a PR: `npx nx run-many -t lint test build -p api web shared-types`; for changes to
  `nix/` also `nix flake check` with the VM test (`nix build .#checks.x86_64-linux.vm-install`,
  needs KVM). Changed npm dependencies need
  `nix/update-npm-deps-hash.sh`.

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

- Runs as the NixOS service (`nix/module.nix`) on the owner's devbox, as the owner's own user
  (no service user, no sandbox), behind a Cloudflare Tunnel and Access. The host configuration
  is the private repository `welles/nixos-config`; the owner deploys with the next switch.
  Breaking changes to the module's options or the API's environment need a matching
  nixos-config PR merged together.
- Since 2026-12-14 there is no container any more (no Dockerfile, no image, no separate session
  user); the Docker Compose stack on the home server is being taken down.

## State (2026-12-15)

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
- Since 2026-12-17: the Desktop page (the devbox's xrdp desktop over VNC, window list) and
  Claude in Chrome for every Claude Code session (`desktop.*` options of the module).
- Deferred by the owner: **Rewind** (undo a turn with its file changes).
- Open: previews of dev servers are built but off on the devbox (no preview domain yet; a
  wildcard two labels below the app's domain needs Cloudflare's Advanced Certificate, or a
  separate domain); `/` autocomplete in the new-session form; whether a failed setup script of
  an added repository should notify; a real test with ChatGPT accounts; Codex threads started
  before an app update do not get app tools added later.
