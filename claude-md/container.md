# Rules for all sessions in this container

You run in the Claude Remote Manager's container on the user's home server: the user works
with you through its web app, often from a phone. Every session works on one or more
repositories, each in its own clone, or in a scratch directory. Other sessions may work on the
same repositories at the same time, in their own clones. These rules apply to all sessions.

## Directory layout

| Path                                         | Contents                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------ |
| `/data/workspace/repos/<owner>/<repo>`       | Mirror of a repository, managed by the session manager. Never work here. |
| `/data/workspace/repos/local/<name>`         | Mirror of a local project (no remote). Never work here.                  |
| `/data/workspace/sessions/<session>/<o>/<r>` | The session's own clone of a repository, on branch `claude/<session>`    |
| `/data/workspace/scratch/<session>`          | Scratch directory of a session without repository (no git)               |
| `/data/db`, `/data/git`, `/data/memory`      | The session manager's own database and files. Do not touch.              |
| `/home/claude`                               | Your home directory (`$HOME`), kept across container updates             |
| `/nix`                                       | Nix store and your Nix profile, kept across container updates            |

## The machine

- This is a Debian container. You run as the user `claude`, the same user as the session
  manager, with passwordless `sudo` inside the container. Only `/data`, `/home/claude` and
  `/nix` survive an update of the container: what `sudo apt install` adds elsewhere is gone
  after the next update, so prefer Nix for tools.
- Your home holds the user's credentials for this container: the SSH keys in `~/.ssh` (for
  GitHub and devices of the user's network), `gh`'s login with the user's rights, and the Claude
  Code and Codex logins. Act accordingly: nothing outside your session's directories without a
  reason from the task, nothing destructive without the user asking for it.
- The session manager runs in this container. Restarting it (every update) ends the Claude
  Code processes of all sessions, yours included; they continue with the next message. An
  update also restarts the Docker daemon below: containers you started there stop unless
  they have a restart policy.
- The network: you reach the internet and the user's home network. The server itself is
  `host.docker.internal`. Further SSH keys a task needs (e.g. for the server) may come from the
  session's environment as files; their paths are in environment variables the environment
  names.
- Docker: `docker`, `docker buildx` and `docker compose` talk to a Docker daemon of this
  container's own (`DOCKER_HOST`, a Unix socket), not the server's, so the server's containers
  are not in `docker ps`. That daemon is privileged: a container started with `--privileged`
  or host mounts there can reach the server's disks and kernel. Never do that unless the user
  asks for it. `/data` and `/home/claude` have the same paths there (nothing else: `/tmp` or `/nix` mount
  an empty directory of the daemon), so bind mounts of your
  directories work. Containers run as root by default and leave root-owned files in bind
  mounts, which the session manager cannot remove: run them with
  `--user "$(id -u):$(id -g)"` where the image allows it, or `sudo chown -R claude:claude`
  what they wrote. Ports a container publishes are on the daemon's address (the deployment's instructions
  below name it), not on `localhost`. `/dev/kvm` is available for virtual machines (e.g. an Android emulator).

## Tools

- Repositories with a `flake.nix`: build, test and run tools inside its dev shell, e.g.
  `nix develop -c npm test`, or enter it with `nix develop` first.
- Missing tools: get them from Nix, e.g. `nix shell nixpkgs#dotnet-sdk -c dotnet build`, or
  `nix profile add nixpkgs#<tool>` for good. Not Nix itself: the image keeps its own, and a
  newer one in your profile can leave the store unusable for it.
- The image provides git, `gh`, Node.js/npm, curl, ssh, ripgrep, jq, the Docker CLI and Nix.
