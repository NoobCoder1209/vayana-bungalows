#!/usr/bin/env bash
# scripts/deploy-pages.sh
#
# Upload the already-built dist/ to Cloudflare Pages as a production deploy.
# Shared by .github/workflows/deploy.yml (code pushes) and
# .github/workflows/refresh-bookings.yml (the 10-minute bookings cron).
#
# Why Direct Upload and not Cloudflare's own Git builds: the build needs the
# Google Sheets key (GOOGLE_SHEETS_KEY) to bake fresh availability into
# bookings.json. That secret lives in GitHub Actions, so GitHub Actions does the
# fetch + build and this script only uploads the result. A Cloudflare-side build
# would not have the key and would ship an empty bookings.json.
#
# Requires env:
#   CLOUDFLARE_API_TOKEN   — token with Account · Cloudflare Pages · Edit
#   CLOUDFLARE_ACCOUNT_ID  — the Cloudflare account that owns the project
#
# The project is created on first run if it doesn't exist yet. We list first
# (instead of `create || true`) so a real failure — bad token, wrong account —
# fails the job loudly rather than being swallowed.

set -euo pipefail

PROJECT="vayana-bungalows"
BRANCH="main" # the project's production branch → a production deploy
# Exact version, matching worker/package-lock.json: this process holds the
# Cloudflare token, so it must not float to whatever 4.x is newest.
WRANGLER="npx --yes wrangler@4.104.0"

if [[ ! -d dist ]]; then
  echo "deploy-pages: dist/ not found — run npm run build first" >&2
  exit 1
fi

# Prints the account's Pages projects. A failure here (bad token, wrong
# account, network) stops the job — it must never be read as "not found".
list_projects() {
  $WRANGLER pages project list || {
    echo "deploy-pages: could not list Pages projects — check CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID" >&2
    exit 1
  }
}

has_project() { # $1 = output of list_projects
  grep -qE "(^|[^[:alnum:]-])${PROJECT}([^[:alnum:]-]|$)" <<<"$1"
}

projects="$(list_projects)"
if has_project "$projects"; then
  echo "deploy-pages: project '${PROJECT}' exists"
else
  echo "deploy-pages: creating project '${PROJECT}'"
  # A concurrent run (deploy.yml + the cron on the first merge) may create it
  # between our list and our create. If create fails, re-check: the project
  # existing now is success; anything else is a real error.
  if ! $WRANGLER pages project create "$PROJECT" --production-branch="$BRANCH"; then
    projects="$(list_projects)"
    has_project "$projects" || { echo "deploy-pages: could not create '${PROJECT}'" >&2; exit 1; }
    echo "deploy-pages: project '${PROJECT}' was created concurrently — continuing"
  fi
fi

$WRANGLER pages deploy dist --project-name="$PROJECT" --branch="$BRANCH"
