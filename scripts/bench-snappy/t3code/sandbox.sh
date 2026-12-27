#!/usr/bin/env bash
# Runs a command inside a bubblewrap sandbox with the file system of mounts.sh:
# the environment is cleared and HOME is the bench folder's own. The network
# stays on (install and build need it). t3code is untrusted code, hence also a
# session of its own, without the caller's terminal to type into.
set -euo pipefail
. "$(dirname "$0")/mounts.sh"
exec bwrap "${MOUNTS[@]}" \
  --unshare-all --share-net --new-session --die-with-parent \
  --clearenv \
  --setenv HOME "$T/home" --setenv USER sandbox --setenv LANG C.UTF-8 \
  --setenv PATH "$T/control:$T/home/.npm-global/bin:$T/node/bin:/usr/bin:/bin" \
  --setenv TMPDIR "$T/home/tmp" \
  --setenv npm_config_prefix "$T/home/.npm-global" \
  --setenv T3CODE_TELEMETRY_ENABLED false \
  --chdir "$T/repo" \
  "$@"
