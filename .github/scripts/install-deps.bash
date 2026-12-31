#!/bin/bash
set -euo pipefail

# Get the base SHA from the first argument
BASE_SHA=${1:-}

if [ -z "$BASE_SHA" ]; then
  echo "Error: Base SHA not provided"
  exit 1
fi

echo "Using base SHA: $BASE_SHA"

# Get list of changed package.json files in examples and e2e-tests directories
changed_files=$(git diff --name-only "$BASE_SHA" HEAD | grep -E "(examples|e2e-tests|integration-tests)/.*package.json" | grep -v -E "e2e-tests/.*/templates?/" || true)

echo "changed_files: $changed_files"

# For each changed package.json, run pnpm install in its directory
for package_json in $changed_files; do
  if [ -f "$(dirname "$package_json")/pnpm-lock.yaml" ]; then
    dir=$(dirname "$package_json")
    echo "Installing dependencies in $dir"
    cd "$dir"
    # Lockfile resolution needs no install scripts or pnpmfile hooks; --ignore-scripts alone
    # still runs .pnpmfile.cjs, and the PAT push later runs on this runner.
    pnpm install --no-frozen-lockfile --ignore-scripts --ignore-pnpmfile
    cd - > /dev/null
  fi
done

workspace_changes=$(git status --porcelain -- ':(glob)**/pnpm-workspace.yaml')
if [ -n "$workspace_changes" ]; then
  echo "Error: pnpm install unexpectedly modified pnpm-workspace.yaml files"
  echo "$workspace_changes"
  git diff -- ':(glob)**/pnpm-workspace.yaml'
  exit 1
fi

lockfile_changes=$(git status --porcelain -- ':(glob)**/pnpm-lock.yaml')
if [ -n "$lockfile_changes" ]; then
  git add -- ':(glob)**/pnpm-lock.yaml'
  git -c core.hooksPath=/dev/null commit -m "chore: update pnpm-lock.yaml files"
  # The workflow pushes in a separate step that holds the token.
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "committed=true" >> "$GITHUB_OUTPUT"
  fi
fi
