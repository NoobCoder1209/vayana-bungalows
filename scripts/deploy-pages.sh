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
# Requires wrangler installed from the Worker's lockfile (`npm ci --prefix
# worker`): this process holds the Cloudflare token, so wrangler and its whole
# dependency tree come from worker/package-lock.json with integrity hashes
# rather than being resolved fresh from npm on every run.
#
# The project is created on first run if it doesn't exist yet. We list first
# (instead of `create || true`) so a real failure — bad token, wrong account —
# fails the job loudly rather than being swallowed.

set -euo pipefail

PROJECT="vayana-bungalows"
BRANCH="main" # the project's production branch → a production deploy
WRANGLER="worker/node_modules/.bin/wrangler"

if [[ ! -d dist ]]; then
  echo "deploy-pages: dist/ not found — run npm run build first" >&2
  exit 1
fi
if [[ ! -x "$WRANGLER" ]]; then
  echo "deploy-pages: $WRANGLER not found — run npm ci --prefix worker first" >&2
  exit 1
fi

# Prints the account's Pages projects as JSON. A failure here (bad token,
# wrong account, network) stops the job — it must never be read as "not found".
list_projects() {
  "$WRANGLER" pages project list --json || {
    echo "deploy-pages: could not list Pages projects — check CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID" >&2
    exit 1
  }
}

# Exact name match on wrangler's JSON ([{"Project Name": "...", ...}]), so a
# different project whose *domain* contains our name can't read as ours.
# Prints "exists" or "missing"; unparseable output fails (aborting the job via
# errexit on the assignment) instead of being read as "missing".
project_state() { # $1 = output of list_projects
  PROJECT="$PROJECT" node -e '
    let raw = "";
    process.stdin.on("data", (c) => (raw += c)).on("end", () => {
      let list;
      try { list = JSON.parse(raw); } catch (e) {
        console.error("deploy-pages: could not parse `wrangler pages project list --json` output");
        process.exit(2);
      }
      const found = Array.isArray(list) && list.some((p) => p["Project Name"] === process.env.PROJECT);
      console.log(found ? "exists" : "missing");
    });' <<<"$1"
}

projects="$(list_projects)"
state="$(project_state "$projects")"
if [[ "$state" == exists ]]; then
  echo "deploy-pages: project '${PROJECT}' exists"
else
  echo "deploy-pages: creating project '${PROJECT}'"
  # A concurrent run (deploy.yml + the cron on the first merge) may create it
  # between our list and our create. If create fails, re-check: the project
  # existing now is success; anything else is a real error.
  if ! "$WRANGLER" pages project create "$PROJECT" --production-branch="$BRANCH"; then
    projects="$(list_projects)"
    state="$(project_state "$projects")"
    [[ "$state" == exists ]] || { echo "deploy-pages: could not create '${PROJECT}'" >&2; exit 1; }
    echo "deploy-pages: project '${PROJECT}' was created concurrently — continuing"
  fi
fi

"$WRANGLER" pages deploy dist --project-name="$PROJECT" --branch="$BRANCH"
