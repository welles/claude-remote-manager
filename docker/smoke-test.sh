#!/usr/bin/env bash
# Smoke test of a built image: starts it with throwaway volumes, waits for
# the health check and checks what sessions rely on.
#   docker/smoke-test.sh <image>
set -euo pipefail

image="${1:?usage: docker/smoke-test.sh <image>}"
name="crm-smoke-$$"
cleanup() {
  docker rm -f -v "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Empty volumes without the image's content (as fresh bind mounts are), so
# the first-start path runs: ownership, seeding /nix from the tarball.
docker run -d --name "$name" -e AUTH_MODE=none -e GITHUB=off \
  --mount type=volume,dst=/data,volume-nocopy=true \
  --mount type=volume,dst=/home/claude,volume-nocopy=true \
  --mount type=volume,dst=/nix,volume-nocopy=true \
  "$image" >/dev/null

fail() {
  echo "FAIL: $1" >&2
  docker logs "$name" 2>&1 | tail -n 50 >&2 || true
  exit 1
}

healthy=""
for _ in $(seq 1 90); do
  if docker exec "$name" curl -fsS http://127.0.0.1:8080/api/health >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 2
done
[ -n "$healthy" ] || fail 'the container did not become healthy'

# The API runs as the user, not as root.
[ "$(docker exec "$name" ps -eo user=,args= | awk '$2 == "/usr/local/bin/node" { print $1 }' | sort -u)" = claude ] \
  || fail 'the API does not run as claude'

# What sessions rely on, as the user with a login shell's environment.
in_container() {
  docker exec -u claude -w /home/claude "$name" "$@"
}
in_container sudo -n true || fail 'sudo needs a password'
in_container nix --version >/dev/null || fail 'nix does not run'
in_container sh -c 'test "$(command -v nix)" = /nix/var/nix/profiles/default/bin/nix' \
  || fail 'nix is not the image'"'"'s profile "default"'
in_container sh -c 'test "$(readlink ~/.nix-profile)" = /nix/var/nix/profiles/per-user/claude/profile' \
  || fail '.nix-profile in the home directory does not point to /nix'
for tool in claude codex gh git docker rg jq; do
  in_container "$tool" --version >/dev/null 2>&1 || fail "$tool does not run"
done
in_container ssh -V >/dev/null 2>&1 || fail 'ssh does not run'
in_container docker buildx version >/dev/null || fail 'docker buildx is missing'
in_container docker compose version >/dev/null || fail 'docker compose is missing'
in_container test -w /data/workspace || fail '/data/workspace is not writable'

echo "Smoke test of $image passed"
