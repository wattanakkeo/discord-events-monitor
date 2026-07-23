# syntax=docker/dockerfile:1

# Pinned to the `playwright` version in package.json (1.61.1). This image already
# ships a matching Chromium build, ALL of its system libraries, Xvfb, and Node — so
# there is no apt-get and no browser download at build time. When you bump the
# playwright dependency, bump this tag in lockstep or the browser/library versions
# will drift apart.
FROM mcr.microsoft.com/playwright:v1.61.1-noble

WORKDIR /app

# Install deps first, in their own layer, so edits to src/ don't re-run npm ci.
# devDependencies are intentionally KEPT: the app runs straight from TypeScript via
# `tsx` (a devDependency) — there is no compiled `dist/`. The base image already
# contains the browser binaries at $PLAYWRIGHT_BROWSERS_PATH, so playwright's
# postinstall finds them and skips the ~150MB download.
COPY package.json package-lock.json ./
RUN npm ci

# App source. tsconfig is needed because `tsx` reads it for path/module settings.
COPY tsconfig.json ./
COPY src ./src

# On-disk state lives here: seen.log (dedup), outbox.jsonl (failed-POST buffer),
# audit.jsonl (evidence), and the persistent Chrome profile that holds the logged-in
# Discord session. Mount a volume at /app/data to keep the login (and 2FA) across
# restarts — otherwise every `docker run` starts logged out. Owned by pwuser below.
ENV DATA_DIR=/app/data \
    PROFILE_DIR=/app/data/profile
RUN mkdir -p /app/data && chown -R pwuser:pwuser /app
VOLUME ["/app/data"]

# Run as the image's built-in non-root user so Chromium's sandbox works WITHOUT
# --no-sandbox. The app deliberately launches Chromium with the sandbox enabled
# (src/browser/session.ts), which is why we don't run as root here.
USER pwuser

# The collector opens a HEADED browser on purpose — it must look exactly like a real
# person's logged-in web client (headless:false). A container has no display, so
# xvfb-run hands it a virtual one. No EXPOSE: the collector never listens; it only
# makes OUTBOUND POSTs to FORWARD_URL.
#
# Config is read from the environment at startup (see src/config.ts). Pass it at run
# time with `--env-file ./.env` or repeated `-e` flags; `--env-file-if-exists` in the
# start script simply tolerates the .env being absent inside the container.
CMD ["xvfb-run", "-a", "--server-args=-screen 0 1920x1080x24", "npm", "start"]
