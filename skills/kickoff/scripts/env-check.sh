#!/usr/bin/env bash
# Environment report for kickoff: project, git, GitHub account, Docker, test database hosts, tracked env
# files and stack versions, as `key: value` lines under an ENV-CHECK header.
# Never prints credentials (database URLs are reduced to their host). Always exits 0, so a skill can inject it at
# load time. Network calls (gh) run under a short timeout.
# Usage: bash env-check.sh   (from the project directory)

tmo() { # tmo <seconds> <cmd...>: run with a time limit when a timeout tool exists
  if command -v timeout >/dev/null 2>&1; then timeout "$@"
  elif command -v perl >/dev/null 2>&1; then perl -e 'alarm shift; exec @ARGV' "$@"
  else shift; "$@"; fi
}
redact() { sed -E 's#://[^/@ ]*@#://#'; } # drop user:password@ from URLs
join() { paste -sd, - | sed 's/,/, /g'; }
PRUNE=(-name node_modules -o -name .git -o -name vendor -o -name dist -o -name build -o -name .venv -o -name venv
  -o -name .next -o -name target -o -name Pods)

echo "ENV-CHECK"

# gh auth status is a network call: start it now, read it in the GitHub section.
ghtmp=""
if command -v gh >/dev/null 2>&1 && ghtmp=$(mktemp); then
  trap 'rm -f "$ghtmp"' EXIT
  tmo 8 gh auth status --hostname github.com >"$ghtmp" 2>&1 &
fi

# Project, branch, remote
root=$(git rev-parse --show-toplevel 2>/dev/null)
if [ -n "$root" ]; then
  cd "$root" || exit 0
  echo "repo: $(basename "$root") ($root)"
  current=$(git branch --show-current 2>/dev/null)
  [ -z "$current" ] && current="detached at $(git rev-parse --short HEAD 2>/dev/null)"
  default=$(tmo 5 gh repo view --json defaultBranchRef -q .defaultBranchRef.name 2>/dev/null) && via=gh
  [ -z "$default" ] && default=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##') \
    && via=origin/HEAD
  [ -z "$default" ] && default=$(git config init.defaultBranch) && via=init.defaultBranch
  [ -z "$default" ] && default=main && via=fallback
  echo "branch: $current"
  echo "default-branch: $default (via $via)"
  [ "$current" = "$default" ] && echo "on-default-branch: yes" || echo "on-default-branch: no"
  remotes=$(git remote -v 2>/dev/null | awk '$3=="(push)"{print $1" "$2}' | redact | join)
  echo "remote: ${remotes:-none}"
elif err=$(git --version 2>&1); then
  echo "repo: not a git repo ($PWD)"
else
  echo "repo: git is not runnable here ($(printf '%s' "$err" | head -1 | cut -c1-100))"
fi

# GitHub account
if [ -z "$ghtmp" ]; then
  echo "gh: not installed"
else
  wait
  ghout=$(cat "$ghtmp")
  accounts=$(printf '%s\n' "$ghout" | sed -nE 's/.*Logged in to github\.com account ([^ ]+).*/\1/p' | sort -u | join)
  active=$(printf '%s\n' "$ghout" | awk '/account [^ ]+ /{for(i=1;i<=NF;i++) if($i=="account") a=$(i+1)}
    /Active account: true/{print a; exit}')
  if [ -n "$active" ]; then
    echo "gh-active: $active"
    echo "gh-accounts: $accounts"
  else
    echo "gh-active: none ($(printf '%s\n' "$ghout" | grep -m1 -iE 'not logged|failed|invalid|error|timeout' \
      | sed -E 's/^[[:space:]✓X!-]*//' | cut -c1-100))"
    [ -n "$accounts" ] && echo "gh-accounts: $accounts"
  fi
fi

# Git author (effective, then global)
echo "git-author: $(git config user.name 2>/dev/null || echo '<unset>') <$(git config user.email 2>/dev/null)>"
echo "git-author-global: $(git config --global user.name 2>/dev/null || echo '<unset>')" \
  "<$(git config --global user.email 2>/dev/null)>"

# Docker and compose
compose=$(ls compose.yaml compose.yml docker-compose.yaml docker-compose.yml 2>/dev/null | head -1)
services="" states=""
if [ -n "$compose" ]; then # top-level keys under `services:`, at the first child indent
  services=$(awk '/^services:/{s=1; next} s && /^[^[:space:]#]/{s=0}
    s && match($0, /^[[:space:]]+[A-Za-z0-9_.-]+:/){n=match($0, /[^[:space:]]/); if(!ind) ind=n
      if(n==ind){k=substr($0, n); sub(/:.*/, "", k); print k}}' "$compose")
fi
if ! command -v docker >/dev/null 2>&1; then
  echo "docker: not installed"; states="?"
elif ver=$(tmo 5 docker info --format '{{.ServerVersion}}' 2>/dev/null) && [ -n "$ver" ]; then
  echo "docker: running (server $ver)"
  [ -n "$compose" ] && states=$(tmo 10 docker compose -f "$compose" ps -a --format '{{.Service}}={{.State}}' \
    2>/dev/null)
else
  echo "docker: not running (daemon unreachable)"
  states="?"
fi
if [ -n "$compose" ]; then
  list=$(for s in $services; do
    if [ "$states" = "?" ]; then st=unknown; else
      st=$(printf '%s\n' "$states" | awk -F= -v s="$s" '$1==s{print $2; exit}'); fi
    echo "$s=${st:-not created}"; done | join)
  echo "compose: $compose; ${list:-no services}"
  images=$(awk '/^[[:space:]]+image:/{sub(/^[[:space:]]+image:[[:space:]]*/, ""); gsub(/["'\'']/, ""); print}' \
    "$compose" | join)
  echo "compose-images: ${images:-none}"
else
  echo "compose: none"
fi

# Test database: hosts in env and config files, never the full URL
is_local() {
  case "$1" in localhost|127.0.0.1|::1|0.0.0.0|host.docker.internal) return 0 ;; esac
  for s in $services; do [ "$1" = "$s" ] && return 0; done
  return 1
}
dbfiles=$(find . -maxdepth 3 \( "${PRUNE[@]}" \) -prune -o -type f \( -name '.env*' -o -name 'database.yml' \
  -o -name 'knexfile.*' -o -name 'ormconfig.*' -o -name 'drizzle.config.*' -o -name 'prisma.config.*' \
  -o -name 'application*.yml' -o -name 'application*.yaml' -o -name 'application*.properties' \
  -o -name 'appsettings*.json' -o -name 'settings.py' -o -name 'config.exs' -o -name 'dev.exs' -o -name 'test.exs' \
  -o -name 'wrangler.toml' \) -print 2>/dev/null | sed 's#^\./##' | sort)
scheme='(postgres(ql)?|mysql|mariadb|mongodb(\+srv)?|rediss?|sqlserver|mssql|cockroachdb|clickhouse)(:[a-z]+)?'
found=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "$f" in *.example|*.sample|*.template|*.dist|*.defaults) tag=" template" ;; *) tag="" ;; esac
  # A bare `host` key counts only in database config files; in .env files the key must name a database.
  case "$f" in .env*|*/.env*) hostkey='(DB|DATABASE|POSTGRES|PG|MYSQL|MONGO|REDIS)[A-Z_]*HOST$' ;;
    *) hostkey='((DB|DATABASE|POSTGRES|PG|MYSQL|MONGO|REDIS)[A-Z_]*)?HOST$' ;; esac
  while IFS= read -r line; do
    key=$(printf '%s' "$line" \
      | sed -nE 's/^[[:space:]]*(export[[:space:]]+)?["'\'']?([A-Za-z0-9_.-]+)["'\'']?[[:space:]]*[:=].*/\2/p')
    val=$(printf '%s' "$line" | sed -E 's/^[^:=]*[:=][[:space:]]*//; s/,[[:space:]]*$//; s/^["'\'']//; s/["'\'']$//')
    # Greedy `[^/]*@` skips user:password@ up to the last @ before the path, so no credential reaches the output.
    host=$(printf '%s' "$val" | sed -nE "s#.*$scheme://([^/]*@)?(\[[^]]*\]|[^:/?,;]+).*#\6#p")
    if [ -z "$host" ]; then
      printf '%s' "$key" | grep -qiE "^$hostkey" || continue
      host=$val
    fi
    case "$host" in '') continue ;; *'${'*|*'$('*|*'{{'*|*'<%'*) verdict="unresolved variable" ;;
      *) if is_local "$host"; then verdict=local; else verdict=REMOTE; fi ;; esac
    echo "db: $f ${key:-?} host=$host ($verdict$tag)"
    found=1
  done < <(grep -iE '://|host' "$f" 2>/dev/null | grep -vE '^[[:space:]]*(#|//)')
done <<< "$dbfiles"
[ "$found" = 1 ] || echo "db: none found in .env* or config files"

# Tracked env files and .gitignore coverage
if [ -n "$root" ]; then
  tracked=$(git ls-files -- '.env*' '*/.env*' 2>/dev/null \
    | grep -vE '\.(example|sample|template|dist|defaults)$' | join)
  echo "tracked-env: ${tracked:-none}"
  git check-ignore -q --no-index .env 2>/dev/null && echo "gitignore-env: .env ignored" \
    || echo "gitignore-env: .env NOT ignored"
fi

# Stack: installed or lockfile versions first, manifest range otherwise
manifests=$(find . -maxdepth 3 \( "${PRUNE[@]}" \) -prune -o -type f \( -name package.json -o -name go.mod \
  -o -name Cargo.toml -o -name pyproject.toml -o -name requirements.txt -o -name Gemfile -o -name composer.json \
  -o -name pubspec.yaml -o -name mix.exs -o -name '*.csproj' -o -name pom.xml -o -name 'build.gradle*' \
  -o -name '*.lock' -o -name '*.lockb' -o -name package-lock.json -o -name pnpm-lock.yaml -o -name go.sum \) \
  -print 2>/dev/null \
  | sed 's#^\./##' | sort | head -30 | join)
echo "stack-files: ${manifests:-none}"
pkgjsons=$(find . -maxdepth 3 \( "${PRUNE[@]}" \) -prune -o -type f -name package.json -print 2>/dev/null | sort)
if [ -n "$pkgjsons" ]; then
  node_ver() { # node_ver <pkg> <package dir>: installed version, then the root lockfile's, else empty
    local p=$1 v
    v=$(cat "$2/node_modules/$p/package.json" "node_modules/$p/package.json" 2>/dev/null \
      | sed -nE 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' | head -1)
    [ -z "$v" ] && [ -f package-lock.json ] && v=$(awk -v k="\"node_modules/$p\": {" 'index($0,k){f=1}
      f && /"version"/{gsub(/.*"version": *"|".*/,""); print; exit}' package-lock.json)
    [ -z "$v" ] && [ -f pnpm-lock.yaml ] && v=$(awk -v a="      $p:" -v b="      '$p':" '$0==a||$0==b{f=1; next}
      f && /version:/{sub(/.*version: */,""); sub(/\(.*/,""); print; exit}' pnpm-lock.yaml)
    [ -z "$v" ] && [ -f yarn.lock ] && v=$(awk -v p="$p@" 'index($0,p)==1||index($0,"\""p)==1{f=1; next}
      f && /^  version/{gsub(/.*version:? *"?|".*/,""); print; exit}' yarn.lock)
    [ -z "$v" ] && [ -f bun.lock ] && v=$(grep -m1 -oE "\"$p\": \[\"$p@[^\"]+" bun.lock | sed 's/.*@//')
    printf '%s' "$v"
  }
  deps=""
  for p in next react react-native expo vue nuxt svelte @sveltejs/kit astro @remix-run/react @angular/core \
    express fastify hono @nestjs/core koa elysia prisma @prisma/client drizzle-orm typeorm sequelize mongoose \
    @supabase/supabase-js typescript vite tailwindcss electron; do
    for f in $pkgjsons; do # first package.json that declares it
      range=$(grep -m1 -E "\"$p\"[[:space:]]*:" "$f" | sed -nE 's/.*:[[:space:]]*"([^"]+)".*/\1/p')
      [ -n "$range" ] && break
    done
    [ -z "$range" ] && continue
    v=$(node_ver "$p" "$(dirname "$f")")
    deps="$deps, $p@${v:-$range (range)}"
  done
  echo "node: ${deps#, }"
  [ -f .nvmrc ] && echo "node-version: $(head -1 .nvmrc) (.nvmrc)"
fi
pyman=$(ls pyproject.toml requirements.txt 2>/dev/null | head -1)
if [ -n "$pyman" ]; then
  pylock=$(ls uv.lock poetry.lock 2>/dev/null | head -1)
  deps=""
  for p in django fastapi flask starlette litestar sqlalchemy sqlmodel pydantic celery alembic psycopg psycopg2 \
    asyncpg uvicorn gunicorn; do
    grep -qiE "^[[:space:]\"']*$p([^a-z0-9_-]|$)" "$pyman" || continue
    v=""
    [ -n "$pylock" ] && v=$(awk -v n="name = \"$p\"" '$0==n{f=1; next} f && /^version = /{gsub(/.*= "|"/, ""); print
      exit}' "$pylock")
    [ -z "$v" ] && v="$(grep -m1 -iE "^[[:space:]\"']*$p([^a-z0-9_-]|$)" "$pyman" | sed -E "s/[\"']//g;
      s/,.*//; s/^[[:space:]]*$p//; s/^[[:space:]=]*//") (range)"
    deps="$deps, $p@$v"
  done
  echo "python: ${deps#, }"
fi
if [ -f go.mod ]; then
  deps=$(awk '/^go [0-9]/{print "go@"$2}
    /(gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi|gorm\.io\/gorm|jackc\/pgx)/{
      print ($1=="require" ? $2"@"$3 : $1"@"$2)}' go.mod | join)
  echo "go: $deps"
fi
exit 0
