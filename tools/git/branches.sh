#!/usr/bin/env bash
# Branch safety for the "merge first, then archive" rule (AGENTS.md → Working rules).
#
#   tools/git/branches.sh check            report every branch and archive tag; exit 1 if any work is not in main
#   tools/git/branches.sh retire <branch>  tag archive/<branch>, push the tag, delete the branch locally and on GitHub
#                                          — REFUSES unless every change on the branch is already in origin/main
#   tools/git/branches.sh ready            exit 1 if the current branch has work not in main (run before a new task)
#
# "In main" means: the branch tip is an ancestor of origin/main, or every commit on the branch has an identical change
# already in origin/main (git cherry shows no "+"), which covers rebased or rewritten history.
set -euo pipefail

MAIN=origin/main

missing_commits() { # prints the commits on $1 whose change is not in main
  git cherry "$MAIN" "$1" | awk '$1 == "+" { print $2 }'
}

is_in_main() {
  git merge-base --is-ancestor "$1" "$MAIN" && return 0
  [ -z "$(missing_commits "$1")" ]
}

show_missing() {
  missing_commits "$1" | while read -r c; do echo "      $(git log -1 --format='%h %s' "$c")"; done
}

cmd_check() {
  git fetch -q --prune --tags origin
  local bad=0 ref
  echo "Branches (compared with $MAIN):"
  for ref in $(git for-each-ref --format='%(refname:short)' refs/heads refs/remotes/origin | grep -vE '^(main|prod|origin/main|origin/prod|origin/HEAD|origin)$'); do
    if is_in_main "$ref"; then echo "  ok        $ref"; else echo "  NOT MERGED $ref"; show_missing "$ref"; bad=1; fi
  done
  echo "Archive tags:"
  local reviewed="$(dirname "$0")/archive-reviewed.txt" sha
  for ref in $(git tag -l 'archive/*'); do
    if is_in_main "$ref"; then echo "  ok        $ref"; continue; fi
    sha=$(git rev-parse --short=7 "$ref^{commit}")
    if grep -qE "^$ref $sha " "$reviewed" 2>/dev/null; then echo "  reviewed  $ref (see $(basename "$reviewed"))"; continue; fi
    echo "  NOT MERGED $ref"; show_missing "$ref"; bad=1
  done
  local n
  n=$(git for-each-ref --format='%(refname:short)' refs/remotes/origin | grep -vcE '^(origin/main|origin/prod|origin/HEAD|origin)$' || true)
  echo "Branches on GitHub besides main: $n (rule: at most 5)"
  [ "$n" -le 5 ] || bad=1
  [ "$bad" -eq 0 ] && echo "RESULT: all work is in main." || echo "RESULT: problems above — merge or get the owner's decision."
  return "$bad"
}

cmd_ready() {
  git fetch -q origin main
  local b
  b=$(git branch --show-current)
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then echo "Uncommitted changes on $b."; exit 1; fi
  [ "$b" = main ] && { echo "On main: ready."; return 0; }
  if is_in_main "$b"; then echo "$b is fully in main: ready for the next task."; else
    echo "$b has work that is NOT in main — merge it (pull request) before starting the next task:"; show_missing "$b"; exit 1
  fi
}

cmd_retire() {
  local b="${1:?usage: retire <branch>}"
  [ "$b" != main ] && [ "$b" != prod ] || { echo "Never retire main or prod."; exit 1; }
  git fetch -q --prune --tags origin
  local tip
  if git rev-parse -q --verify "refs/remotes/origin/$b" >/dev/null; then tip="origin/$b"; else tip="$b"; fi
  # The local copy may hold commits that were never pushed; check both.
  for ref in "$b" "origin/$b"; do
    git rev-parse -q --verify "$ref" >/dev/null || continue
    if ! is_in_main "$ref"; then
      echo "REFUSED: $ref has work that is not in main:"; show_missing "$ref"
      echo "Merge it into main first, or get the owner's decision."; exit 1
    fi
  done
  local sha; sha=$(git rev-parse "$tip")
  if git rev-parse -q --verify "refs/tags/archive/$b" >/dev/null; then
    [ "$(git rev-list -n1 "archive/$b")" = "$sha" ] || { echo "REFUSED: archive/$b exists and points elsewhere."; exit 1; }
  else
    git tag -a "archive/$b" "$sha" -m "Archived branch '$b' (last commit ${sha:0:10}), archived $(date +%F), merged into main. Restore with: git switch -c $b archive/$b"
  fi
  git push -q origin "refs/tags/archive/$b"
  git ls-remote --exit-code --tags origin "refs/tags/archive/$b" >/dev/null || { echo "Tag push not confirmed; branch kept."; exit 1; }
  git rev-parse -q --verify "refs/remotes/origin/$b" >/dev/null && git push -q origin --delete "$b"
  git rev-parse -q --verify "refs/heads/$b" >/dev/null && git branch -D "$b"   # safe: proven in main above
  echo "Retired $b → archive/$b (${sha:0:7})."
}

case "${1:-check}" in
  check) cmd_check ;;
  ready) cmd_ready ;;
  retire) shift; cmd_retire "$@" ;;
  *) echo "usage: $0 check | ready | retire <branch>"; exit 2 ;;
esac
