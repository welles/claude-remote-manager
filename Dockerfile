# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Build: web app and API through Nx.
# ---------------------------------------------------------------------------
FROM node:24-trixie-slim AS build
WORKDIR /src
ENV NX_DAEMON=false \
    NX_NO_CLOUD=true \
    NX_SKIP_NX_CACHE=true

# better-sqlite3 may compile itself (node-gyp) when npm skips its prebuilt
# binary; build stage only, the runtime image gets no toolchain.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

# Dependencies first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npx nx run-many -t build -p web api

# Production dependencies of the API, from the lockfile Nx generates for it.
WORKDIR /src/dist/apps/api
RUN npm ci --omit=dev --no-audit --no-fund

# ---------------------------------------------------------------------------
# Runtime: one user, "claude", who runs the API and every session, with
# passwordless sudo inside the container, git, gh, ssh, the Docker CLI
# (the daemon is a dind container next to this one, see README.md) and
# single-user Nix. The container keeps sessions away from the server; it is
# no security boundary (see README.md).
# ---------------------------------------------------------------------------
FROM node:24-trixie-slim

ARG NIX_VERSION=2.35.6
ARG USER_NAME=claude
ARG USER_UID=1000
ARG USER_GID=1000

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash-completion ca-certificates curl git gnupg jq less locales openssh-client \
        procps ripgrep sudo tini unzip xz-utils zstd \
    && sed -i 's/^# *\(en_US.UTF-8\)/\1/' /etc/locale.gen && locale-gen \
    && install -m 0755 -d /etc/apt/keyrings \
    # gh from GitHub's repository (Debian's is two years behind).
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list \
    # Docker's CLI, Buildx and Compose from Docker's repository (no daemon).
    && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
    && echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian trixie stable" \
        > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends gh docker-ce-cli docker-buildx-plugin docker-compose-plugin \
    && rm -rf /var/lib/apt/lists/*

# The base image's "node" user (UID/GID 1000) becomes the session user, with
# sudo without a password, as the owner's user has on a machine of their own.
RUN groupmod -n "${USER_NAME}" -g "${USER_GID}" node \
    && usermod -l "${USER_NAME}" -u "${USER_UID}" -g "${USER_GID}" -d "/home/${USER_NAME}" -m -s /bin/bash node \
    && { echo "${USER_NAME} ALL=(ALL:ALL) NOPASSWD: ALL"; \
         echo 'Defaults env_keep += "DOCKER_HOST"'; } > /etc/sudoers.d/${USER_NAME} \
    && chmod 0440 /etc/sudoers.d/${USER_NAME}

# Nix, single-user, owned by the user, with flakes enabled. Nix itself is in
# the profile /nix/var/nix/profiles/default, which only the image changes;
# the user's own profile (~/.nix-profile, for `nix profile add`) starts
# empty, so its format is the user's choice. Both live in /nix (a volume),
# not in the home directory (another volume), so that either can start
# empty: ~/.nix-profile is linked by the entrypoint.
COPY docker/nix.conf /etc/nix/nix.conf
RUN mkdir -m 0755 /nix && chown "${USER_UID}:${USER_GID}" /nix
# HOME and USER only for this step, not as ENV of the image: a root
# `docker exec` must get root's home, not write into the user's.
USER ${USER_NAME}
WORKDIR /home/${USER_NAME}
RUN export HOME=/home/${USER_NAME} USER=${USER_NAME} \
    && curl -fsSL "https://releases.nixos.org/nix/nix-${NIX_VERSION}/install" -o /tmp/nix-install \
    && sh /tmp/nix-install --no-daemon --no-channel-add --no-modify-profile \
    && rm /tmp/nix-install \
    # The Nix package itself (not the installer's user environment).
    && nix="$(dirname "$(dirname "$(readlink -f "${HOME}/.nix-profile/bin/nix")")")" \
    && "${nix}/bin/nix-env" --profile /nix/var/nix/profiles/default --set "${nix}" \
    && rm -rf "${HOME}/.nix-profile" "${HOME}/.local/state/nix" "${HOME}/.nix-defexpr" "${HOME}/.nix-channels" \
    # The installer's user environment is garbage now.
    && rm -f /nix/var/nix/profiles/per-user/${USER_NAME}/profile* \
    && /nix/var/nix/profiles/default/bin/nix --version \
    # Seed for an empty or outdated /nix volume, see docker/entrypoint.sh.
    && mkdir -p /tmp/nix-seed \
    && echo "${nix}" > /tmp/nix-seed/profile \
    && "${nix}/bin/nix-store" --dump-db $("${nix}/bin/nix-store" -qR "${nix}") > /tmp/nix-seed/db.dump \
    && tar -C /nix -cf - . | zstd -q -T0 -19 -o /tmp/nix-seed/nix.tar.zst

USER root
RUN mv /tmp/nix-seed /opt/nix-seed && chown -R root:root /opt/nix-seed

# The global instructions of every session (SESSION_INSTRUCTIONS_FILE): this
# container, then the rules shared with every deployment. Not
# /etc/claude-code/CLAUDE.md, so a terminal's Claude Code here loads only
# the user's own.
COPY claude-md/container.md claude-md/core.md /tmp/claude-md/
RUN mkdir -p /etc/claude-remote-manager \
    # The combined instructions with a deployment's part (docker/entrypoint.sh)
    && install -d -o ${USER_NAME} -g ${USER_NAME} /var/lib/claude-remote-manager \
    && { cat /tmp/claude-md/container.md; echo; cat /tmp/claude-md/core.md; } \
        > /etc/claude-remote-manager/CLAUDE.md \
    && rm -rf /tmp/claude-md
COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/app-entrypoint

WORKDIR /app
COPY --from=build /src/dist/apps/api ./
COPY --from=build /src/dist/apps/web/browser ./public

# The Agent SDK runs the Claude Code binary of its platform package. Link it
# as `claude` for a terminal, so the CLI and the sessions use the same
# version (updated with the SDK); DISABLE_AUTOUPDATER keeps it that way.
RUN claude="$(ls /app/node_modules/@anthropic-ai/claude-agent-sdk-linux-*/claude | head -n 1)" \
    && test -x "${claude}" \
    && ln -s "${claude}" /usr/local/bin/claude \
    && claude --version
# Codex likewise: the native binary of the app's pinned @openai/codex.
RUN codex="$(ls /app/node_modules/@openai/codex-linux-*/vendor/*/bin/codex | head -n 1)" \
    && test -x "${codex}" \
    && ln -s "${codex}" /usr/local/bin/codex \
    && codex --version

# Data layout (see README.md, "Running in Docker"): every path below is a
# volume. /data/workspace holds mirrors, session clones and scratch
# directories on one filesystem, so clones can hardlink the mirrors' objects.
# The home directory holds what a user's home holds: Claude Code's and
# Codex's logins, ~/.ssh, gh's login, ~/.gitconfig.
ENV NODE_ENV=production \
    PORT=8080 \
    LISTEN_ADDRESS=0.0.0.0 \
    WEB_ROOT=/app/public \
    DB_DIR=/data/db \
    WORKSPACE_DIR=/data/workspace \
    MEMORY_DIR=/data/memory \
    API_GIT_CONFIG_GLOBAL=/data/git/gitconfig \
    SESSION_INSTRUCTIONS_FILE=/etc/claude-remote-manager/CLAUDE.md \
    GH_EXECUTABLE=/usr/bin/gh \
    DISABLE_AUTOUPDATER=1 \
    LANG=en_US.UTF-8 \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    NIX_SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    PATH=/home/${USER_NAME}/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN mkdir -p /data/workspace /data/db /data/git /data/memory \
    && chown -R "${USER_UID}:${USER_GID}" /data

# Version and commit the image was built from, reported by /api/health.
# Last, so a new commit only changes this layer.
ARG VERSION=0.0.0
ARG COMMIT=""
ARG COMMIT_TIME=""
ENV APP_VERSION=${VERSION} \
    APP_COMMIT=${COMMIT} \
    APP_COMMIT_TIME=${COMMIT_TIME}

# Starts as root: the entrypoint gives the volumes to the user and drops to
# it (see docker/entrypoint.sh).
VOLUME ["/data", "/home/claude", "/nix"]
EXPOSE 8080
# The start period covers seeding an empty /nix on the first start.
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --start-interval=2s --retries=3 \
    CMD curl -fsS -o /dev/null "http://127.0.0.1:${PORT}/api/health" || exit 1
ENTRYPOINT ["tini", "--", "app-entrypoint"]
# The image's Node, not one the user installed with Nix (the native
# modules are built for this one).
CMD ["/usr/local/bin/node", "/app/main.js"]
