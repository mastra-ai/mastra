#!/usr/bin/env bash
# Versions pending changesets in alpha prerelease mode. Used as the changesets/action version-script
# (Version Packages PR) and by the Cron Alpha Version workflow, so both produce the same result.
set -euo pipefail

# Changesets v3 exits 1 when there is nothing to release; an idle cron run is not a failure.
pnpm changeset-cli version --allow-no-changes

# @mastra/mcp-docs-server ships the docs snapshot, so it gets a new alpha whenever anything else is versioned.
if ! git diff --quiet; then
  (cd packages/mcp-docs-server && pnpm version prerelease --preid alpha --no-git-checks --no-git-tag-version)
fi
