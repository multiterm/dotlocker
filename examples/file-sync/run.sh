#!/usr/bin/env sh
set -eu
: "${DOTLOCKER_TOKEN:?A private read credential is required}"
: "${DOTLOCKER_RUNTIME:?Select one repository runtime}"
: "${1:?Supply the directory of reviewed encrypted inputs}"
exec pnpm exec dotlocker plan "$1" --json
