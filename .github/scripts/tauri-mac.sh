#!/usr/bin/env bash
# Stands in for `tauri` in release.yml's macOS build: tauri-action runs it as `tauri-mac.sh build
# --target x86_64-apple-darwin`. It builds the app here while release-mac-arm.yml builds the same
# on an Apple Silicon runner, takes whichever is ready first, and bundles and signs it here.
# If the other build can't be found, fails or can't be used, this one simply runs to the end.
#
# Environment: GITHUB_TOKEN, GITHUB_REPOSITORY, RACE_ID (marks the other run), CACHE_HIT ("true"
# if the Rust cache matched), POLL (seconds between looks)
set -uo pipefail
set -m # The build gets its own process group, so cargo and rustc are stopped with it.
[ "${1:-}" = build ] || { echo "Expected: build --target <target>" >&2; exit 2; }
shift
target=x86_64-apple-darwin
[ "$*" = "--target $target" ] || { echo "Expected: build --target $target, got: $*" >&2; exit 2; }
export GH_TOKEN="${GH_TOKEN:-$GITHUB_TOKEN}"
api="repos/$GITHUB_REPOSITORY/actions"
bin="src-tauri/target/$target/release/folio"
run="" build="" winner=""

# shellcheck disable=SC2016 # $ENV is jq's, not the shell's.
find_run() {
  gh api "$api/workflows/release-mac-arm.yml/runs?event=workflow_dispatch&per_page=20" \
    --jq '[.workflow_runs[] | select(.display_title | endswith(" " + $ENV.RACE_ID))][0].id // empty' 2>/dev/null
}
cancel_arm() {
  [ -n "$run" ] || run=$(find_run)
  [ -n "$run" ] || return 0
  gh api -X POST "$api/runs/$run/cancel" --silent 2>/dev/null || true
}
take_arm() { # Check the other run's binary, then put it in place of ours.
  local dir
  dir=$(mktemp -d)
  gh run download "$run" --repo "$GITHUB_REPOSITORY" -n folio-x86_64 -D "$dir" || return 1
  [ "$(lipo -archs "$dir/folio")" = x86_64 ] || return 1
  kill -TERM -- "-$build" 2>/dev/null
  wait "$build" 2>/dev/null
  mkdir -p "$(dirname "$bin")"
  cp "$dir/folio" "$bin" && chmod +x "$bin"
}

# The build doesn't get the token.
env -u GH_TOKEN -u GITHUB_TOKEN npm run tauri -- build --target "$target" --no-bundle &
build=$!

if [ "${CACHE_HIT:-}" != true ]; then
  # Stopped halfway, it would save an incomplete cache that later releases then start from.
  echo "No matching cache: building to the end to make one."
  cancel_arm
else
  while kill -0 "$build" 2>/dev/null; do
    sleep "${POLL:-10}"
    [ -n "$run" ] || run=$(find_run)
    [ -n "$run" ] || continue
    state=$(gh api "$api/runs/$run" --jq '.status + "/" + (.conclusion // "")' 2>/dev/null)
    case "$state" in
      completed/success)
        kill -0 "$build" 2>/dev/null || break # Ours is ready too.
        if take_arm; then winner=arm; break; fi
        kill -0 "$build" 2>/dev/null || break
        echo "::warning::Could not use the Apple Silicon runner's build: going on with this one."
        break ;;
      completed/*)
        echo "The Apple Silicon run ended (${state}): going on with this build."
        break ;;
    esac
  done
fi

if [ "$winner" = arm ]; then
  echo "::notice::Using the build from the Apple Silicon runner, which was ready first."
else
  wait "$build"
  code=$?
  cancel_arm
  [ "$code" -eq 0 ] || exit "$code"
  echo "::notice::Using the build from the Intel runner."
fi
exec env -u GH_TOKEN -u GITHUB_TOKEN npm run tauri -- bundle --target "$target"
