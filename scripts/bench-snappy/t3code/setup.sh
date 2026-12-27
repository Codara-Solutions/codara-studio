#!/usr/bin/env bash
# Prepares $T3CODE_BENCH_DIR for the t3code side of the benchmark: fetches a
# checksum-verified Node and installs a fake `pi` that streams the benchmark's
# reply, then clones, installs and builds t3code inside the sandbox.
#
#   T3CODE_BENCH_DIR=/path/to/empty/folder scripts/bench-snappy/t3code/setup.sh
#
# Optional: T3CODE_REF (commit or branch), NODE_VERSION (default 26.12.1).
set -euo pipefail
T="${T3CODE_BENCH_DIR:?set T3CODE_BENCH_DIR}"
HERE="$(cd "$(dirname "$0")" && pwd)"
NODE_VERSION="${NODE_VERSION:-26.12.1}"
mkdir -p "$T/home" "$T/repo" "$T/control" "$T/profile-template"

if [ ! -x "$T/node/bin/node" ]; then
  archive="node-v$NODE_VERSION-linux-x64.tar.xz"
  (cd "$T" && curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/$archive" \
    && curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" | grep " $archive\$" | sha256sum -c - \
    && tar xf "$archive" && mv "node-v$NODE_VERSION-linux-x64" node && rm "$archive")
fi

cp "$HERE/fake-pi.mjs" "$T/control/fake-pi.mjs"
cat > "$T/control/pi" <<PI
#!/bin/sh
export FAKE_PI_TRANSCRIPT="$T/repo/apps/server/src/orchestration-v2/testkit/fixtures/simple/pi_transcript.ndjson"
export FAKE_PI_LAST_DELTA="$T/home/last-delta.txt"
exec node "\$(dirname "\$0")/fake-pi.mjs" "\$@"
PI
chmod +x "$T/control/pi"

# Everything below touches files t3code's code may have written, git's own
# config and hooks included, so it runs in the sandbox (see mounts.sh).
"$HERE/sandbox.sh" mkdir -p "$T/home/tmp"
if ! "$HERE/sandbox.sh" test -d "$T/repo/.git"; then
  "$HERE/sandbox.sh" git clone https://github.com/pingdotgg/t3code.git "$T/repo"
fi
if [ -n "${T3CODE_REF:-}" ]; then
  "$HERE/sandbox.sh" git fetch origin "$T3CODE_REF"
  "$HERE/sandbox.sh" git checkout --detach FETCH_HEAD
fi

pnpm_version="$("$HERE/sandbox.sh" sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' package.json)"
"$HERE/sandbox.sh" npm install -g "pnpm@$pnpm_version"
"$HERE/sandbox.sh" pnpm install --frozen-lockfile
"$HERE/sandbox.sh" bash -c 'pnpm --filter @t3tools/desktop run ensure:electron && pnpm run build:desktop'
"$HERE/sandbox.sh" git log -1 --format='t3code ready at %H (%cd)'
