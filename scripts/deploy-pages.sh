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
WRANGLER="npx --yes wrangler@4"

if [[ ! -d dist ]]; then
  echo "deploy-pages: dist/ not found — run npm run build first" >&2
  exit 1
fi

projects_file="$(mktemp)"
$WRANGLER pages project list > "$projects_file"
if grep -qE "(^|[^[:alnum:]-])${PROJECT}([^[:alnum:]-]|$)" "$projects_file"; then
  echo "deploy-pages: project '${PROJECT}' exists"
else
  echo "deploy-pages: creating project '${PROJECT}'"
  $WRANGLER pages project create "$PROJECT" --production-branch="$BRANCH"
fi

# --commit-dirty: the build writes public/assets/data/bookings.json into the
# checkout, which wrangler would otherwise warn about as an uncommitted change.
$WRANGLER pages deploy dist --project-name="$PROJECT" --branch="$BRANCH" --commit-dirty=true
