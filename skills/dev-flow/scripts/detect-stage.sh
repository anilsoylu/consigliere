#!/usr/bin/env bash
# Repo signals for dev-flow's stage detection: branch, working tree, diff size, commits ahead of the default branch and
# the branch's PR, as `key: value` lines under a DEV-FLOW-STAGE header, plus the stage the repo state alone points to.
# Always exits 0, so a skill can inject it at load time. The gh call runs under a short timeout.
# Usage: bash detect-stage.sh   (from the project directory)

tmo() { # tmo <seconds> <cmd...>: run with a time limit when a timeout tool exists
  if command -v timeout >/dev/null 2>&1; then timeout "$@"
  elif command -v perl >/dev/null 2>&1; then perl -e 'alarm shift; exec @ARGV' "$@"
  else shift; "$@"; fi
}

echo "DEV-FLOW-STAGE"
root=$(git rev-parse --show-toplevel 2>/dev/null)
if [ -z "$root" ]; then
  if err=$(git --version 2>&1); then echo "repo: not a git repo"
  else echo "repo: git is not runnable here ($(printf '%s' "$err" | head -1 | cut -c1-100))"; fi
  echo "repo-hint: none (no git signals; use the user's words)"
  exit 0
fi
cd "$root" || exit 0

current=$(git branch --show-current 2>/dev/null)
default=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##')
[ -z "$default" ] && default=$(tmo 5 gh repo view --json defaultBranchRef -q .defaultBranchRef.name 2>/dev/null)
for b in main master; do
  [ -z "$default" ] && git rev-parse -q --verify "refs/heads/$b" >/dev/null && default=$b
done
echo "branch: ${current:-detached} (default: ${default:-unknown})"

staged=$(git diff --cached --name-only 2>/dev/null | wc -l | tr -d ' ')
unstaged=$(git diff --name-only 2>/dev/null | wc -l | tr -d ' ')
untracked=$(git ls-files --others --exclude-standard 2>/dev/null | wc -l | tr -d ' ')
echo "working-tree: staged $staged, unstaged $unstaged, untracked $untracked"
changed=$(git status --porcelain 2>/dev/null | head -10 \
  | awk '{c=substr($0,1,2); gsub(/ /,"",c); print c" "substr($0,4)}' | paste -sd, - | sed 's/,/, /g')
[ -n "$changed" ] && echo "changed: $changed$([ $((staged + unstaged + untracked)) -gt 10 ] && echo ', ...')"
if git rev-parse -q --verify HEAD >/dev/null; then
  stat=$(git diff HEAD --shortstat 2>/dev/null | sed 's/^ //')
  echo "diff-vs-head: ${stat:-none}"
else
  echo "diff-vs-head: no commits yet"
fi

ahead=0
if [ -n "$default" ] && [ "$current" != "$default" ]; then
  base=$(git rev-parse -q --verify "origin/$default" >/dev/null && echo "origin/$default" || echo "$default")
  if counts=$(git rev-list --left-right --count "$base...HEAD" 2>/dev/null); then
    set -- $counts
    ahead=$2
    echo "commits: ahead $2, behind $1 (vs $base)"
  else
    echo "commits: unknown ($base not found)"
  fi
fi

pr="none"
if [ -z "$current" ] || [ "$current" = "$default" ]; then
  pr="n/a (on the default branch or detached)"
elif ! command -v gh >/dev/null 2>&1; then
  pr="unknown (gh not installed)"
elif out=$(tmo 8 gh pr view --json number,state,isDraft,url \
  -q '"#\(.number) \(.state)\(if .isDraft then " draft" else "" end) \(.url)"' 2>&1); then
  pr=$out
elif printf '%s' "$out" | grep -qi 'no pull requests found'; then
  pr="none"
elif printf '%s' "$out" | grep -qi 'no git remotes'; then
  pr="none (no remote)"
else
  pr="unknown (gh: $(printf '%s' "$out" | head -1 | cut -c1-80))"
fi
echo "pr: $pr"

# The stage the repo state alone points to; the user's words still decide.
if [ "$staged" -gt 0 ]; then
  hint="commit (staged changes)"
elif [ $((unstaged + untracked)) -gt 0 ]; then
  hint="review (uncommitted changes; build if the user is still writing code)"
elif case "$pr" in "#"*" OPEN"*) true ;; *) false ;; esac; then
  hint="merge (clean tree, open PR)"
elif [ "$ahead" -gt 0 ]; then
  hint="merge (clean tree, $ahead commits ahead, no PR yet)"
else
  hint="none (clean tree, nothing ahead; plan, or end if the user says the project is finished)"
fi
echo "repo-hint: $hint"
exit 0
