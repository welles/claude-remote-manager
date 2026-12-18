#!/bin/sh
# Prepares the volumes, then runs the given command (the API by default) as
# the user "claude", who also runs every session.
#
#   /data         database, the API's git config, workspace (mirrors, clones)
#   /home/claude  the user's home: Claude Code and Codex logins, ~/.ssh,
#                 gh's login, ~/.gitconfig
#   /nix          Nix store and the user's Nix profile
#
# Starts as root only for this script; started as the user itself
# (docker run --user 1000), it skips the owner fixes.
set -eu

# The image's PATH (with the user's Nix profile first) is for the command
# and the sessions; this script runs only the image's own tools, so a tool
# the user installed with Nix cannot replace them.
APP_PATH="$PATH"
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

USER_NAME=claude
HOME_DIR="/home/$USER_NAME"

fail() {
  echo "error: $*" >&2
  exit 1
}

# Runs a command as the user, with its home.
as_user() {
  setpriv --reuid="$USER_NAME" --regid="$USER_NAME" --init-groups -- \
    env HOME="$HOME_DIR" USER="$USER_NAME" LOGNAME="$USER_NAME" "$@"
}

if [ "$(id -u)" = 0 ]; then
  id "$USER_NAME" >/dev/null 2>&1 || fail "user $USER_NAME does not exist"
  # Owners only where the top directory has the wrong one (first start on
  # an empty bind mount, or a volume from elsewhere).
  for dir in /data "$HOME_DIR" /nix; do
    mkdir -p "$dir"
    if [ "$(stat -c %U "$dir")" != "$USER_NAME" ]; then
      echo "Giving $dir to $USER_NAME ..."
      chown -R "$USER_NAME:$USER_NAME" "$dir"
    fi
  done
  run=as_user
else
  [ "$(id -un)" = "$USER_NAME" ] || fail "run the container as root or as $USER_NAME"
  run=
fi

# --- Nix ---------------------------------------------------------------------
# /nix is a volume. Docker fills an empty named volume from the image, but
# not an empty bind mount, and a volume from an older image lacks this
# image's Nix: both get it from the seed in /opt/nix-seed.
$run sh -eu -c '
  seed=/opt/nix-seed
  nix="$(cat "$seed/profile")"
  profile=/nix/var/nix/profiles/default
  user_profile=/nix/var/nix/profiles/per-user/'"$USER_NAME"'/profile
  # The store path of the Nix last seeded completely; a start interrupted
  # while seeding (killed, out of memory) seeds again on the next one.
  marker=/nix/var/nix/image-nix
  if [ "$(cat "$marker" 2>/dev/null || true)" != "$nix" ]; then
    if [ ! -e "$marker" ] && [ ! -e /nix/var/nix/db/db.sqlite ]; then
      echo "Seeding empty /nix from the image ..."
      # Leftovers of an interrupted seed (store paths are read-only).
      chmod -R u+w /nix 2>/dev/null || true
      find /nix -mindepth 1 -delete
      zstd -dc "$seed/nix.tar.zst" | tar -C /nix -xf -
    else
      echo "Adding the image'"'"'s Nix to the existing /nix store ..."
      zstd -dc "$seed/nix.tar.zst" | tar -C /nix -xf - --skip-old-files ./store
      "$nix/bin/nix-store" --load-db < "$seed/db.dump"
    fi
    echo "$nix" > "$marker"
  fi
  # Nix itself: the profile "default" is the image'"'"'s Nix, set again when
  # it is missing or older (a volume from an older image). Only the image
  # changes it; the user'"'"'s tools are in their own profile, which may not
  # exist yet (Nix creates it at the link'"'"'s target).
  if [ "$(readlink -f "$profile" 2>/dev/null || true)" != "$nix" ]; then
    "$nix/bin/nix-env" --profile "$profile" --set "$nix" >/dev/null
  fi
  mkdir -p "$(dirname "$user_profile")"
  ln -sfn "$user_profile" "$HOME/.nix-profile"
'

# --- Home and data -----------------------------------------------------------
$run sh -eu -c '
  mkdir -p "$HOME/.ssh" "$HOME/.config" "$WORKSPACE_DIR" "$DB_DIR" "$MEMORY_DIR" \
    "$(dirname "$API_GIT_CONFIG_GLOBAL")"
  chmod 0700 "$HOME/.ssh" "$DB_DIR"
  touch "$API_GIT_CONFIG_GLOBAL"
'

# --- Session instructions ----------------------------------------------------
# The image's instructions, followed by the deployment's own (e.g. what the
# server and its network are), when EXTRA_INSTRUCTIONS_FILE names a file.
instructions="${SESSION_INSTRUCTIONS_FILE:-/etc/claude-remote-manager/CLAUDE.md}"
if [ -n "${EXTRA_INSTRUCTIONS_FILE:-}" ]; then
  [ -r "$EXTRA_INSTRUCTIONS_FILE" ] || fail "EXTRA_INSTRUCTIONS_FILE $EXTRA_INSTRUCTIONS_FILE is not readable"
  # Not in /tmp, where a cleanup would take every session's instructions.
  combined=/var/lib/claude-remote-manager/instructions.md
  { cat "$instructions"; echo; cat "$EXTRA_INSTRUCTIONS_FILE"; } > "$combined"
  chmod 0644 "$combined"
  instructions="$combined"
fi
export SESSION_INSTRUCTIONS_FILE="$instructions"
unset EXTRA_INSTRUCTIONS_FILE

if [ -n "$run" ]; then
  exec setpriv --reuid="$USER_NAME" --regid="$USER_NAME" --init-groups -- \
    env HOME="$HOME_DIR" USER="$USER_NAME" LOGNAME="$USER_NAME" PATH="$APP_PATH" "$@"
fi
PATH="$APP_PATH"
exec "$@"
