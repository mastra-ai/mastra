#!/usr/bin/env bash
# Shared by the release PR and the alpha cron.
set -euo pipefail

plan=$(mktemp)
trap 'rm -f "$plan"' EXIT
pnpm changeset-cli status --allow-no-changes --output "$plan"

# status can succeed without writing a plan when there are no pending changesets.
if [[ -s "$plan" ]]; then
  needs_docs=$(node -e '
    const { preState, releases } = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const bumps = releases.filter(release => release.type !== "none");
    process.stdout.write(String(preState?.mode === "pre" && preState.tag === "alpha" && bumps.length > 0 &&
      !bumps.some(release => release.name === "@mastra/mcp-docs-server")));
  ' "$plan")
  if [[ "$needs_docs" == true ]]; then
    pnpm changeset-cli add --patch @mastra/mcp-docs-server -m 'Refresh the bundled documentation snapshot.'
  fi
fi

pnpm changeset-cli version --allow-no-changes
