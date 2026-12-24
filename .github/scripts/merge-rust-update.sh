#!/usr/bin/env bash
# Merges the pull request in which Dependabot updates the pinned Rust, once both builds passed on
# it, and prints true if it merged one. Only a pull request that changes nothing but the version
# file. One that failed stays open, to be looked at.
set -euo pipefail
repo=$GITHUB_REPOSITORY
file=.github/rust/rust-toolchain.toml
merged=false

prs=$(gh api "repos/$repo/pulls?state=open&base=main&per_page=100" \
  --jq '.[] | select(.user.login == "dependabot[bot]" and (.draft | not)) | "\(.number) \(.head.sha)"')
while read -r number sha; do
  [ -n "$number" ] || continue
  files=$(gh api --paginate "repos/$repo/pulls/$number/files" --jq '.[].filename')
  [ "$files" = "$file" ] || continue
  windows=$(gh api "repos/$repo/commits/$sha/check-runs?per_page=100" \
    --jq '[.check_runs[] | select(.name == "check (windows-latest)")] | sort_by(.started_at) | last | .conclusion // "none"')
  mac=$(gh api "repos/$repo/commits/$sha/status?per_page=100" \
    --jq '[.statuses[] | select(.context == "macOS の確認")][0].state // "none"')
  echo "#$number: Windows $windows, Mac $mac" >&2
  if [ "$windows" = success ] && [ "$mac" = success ]; then
    # --match-head-commit: not if something was pushed since the checks
    if gh pr merge "$number" --repo "$repo" --squash --match-head-commit "$sha" >&2; then
      merged=true
    else
      echo "::warning::Could not merge #$number" >&2
    fi
  fi
done <<< "$prs"
echo "$merged"
