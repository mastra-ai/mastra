# @internal/changeset-cli

Run `pnpm changeset` at the workspace root. It preselects changed public packages against `origin/main` (falling back to `main`) and defaults them to patch bumps. Changesets v3 handles the summary and writes the file.

For automation, use `add` to include **only** the named packages:

```sh
pnpm changeset add --minor @mastra/core --patch @mastra/memory -m 'Describe the change here.'
pnpm changeset status --since origin/main
```

The legacy `pnpm changeset -s --minor @mastra/core -m '…'` still includes other changed public packages as patches. Both creation paths update peer dependency ranges when a major bump affects the core fixed group.

Release commands such as `pnpm changeset version`, `pnpm changeset pre exit` and `pnpm changeset git-tag` go directly to Changesets v3. Backport automation runs separately.
