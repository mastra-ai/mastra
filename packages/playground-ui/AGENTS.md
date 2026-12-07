Build from root: `pnpm build:playground-ui`. Test: `pnpm --filter ./packages/playground-ui test`.
Typecheck: `pnpm --filter ./packages/playground-ui typecheck` (standalone `tsc`; CI runs turbo `typecheck`).
`build` is `vite build`; a vite.config.ts plugin runs TS 7 `tsc` (`tsconfig.build.json`) to emit
declarations and fails on type errors. The package builds in ~5s; a slow build is turbo rebuilding upstream deps.

Domain components (`src/domains`) MUST be compound components built on a pure layout, with props
where they make sense. They MUST NOT fetch data: each part receives its data from above (a filter list
gets `filters`, even if fetched from the backend) and exposes callbacks (`onCreate`, `onEdit`, …) for
actions. Data hooks live in `@mastra/react` (`@mastra/react/hooks/<domain>`): never add or re-export
one here (existing re-exports are legacy). Hosts (Studio, Platform, MCP apps) call them and compose the
parts they need. See the `react-best-practices` rule `structure-domain-components-no-fetch`.
Lint enforces it on every domain. Files written before the rule are listed in `oxlint.config.ts`
(`LEGACY_FETCHING_FILES`, `LEGACY_LOADING_PROP_FILES`): take a file off once its hosts own its data; never add one.

PRIMARY tests: Vitest + MSW + typed @mastra/client-js fixtures (`playground-msw-tests` skill), ABOVE
Playwright. Drive the real client + React Query stack; only mock the network; never `vi.mock` our
own data hooks, services, or auth gating. Fixtures live in nearby `__tests__/fixtures/`, typed with
@mastra/client-js response types. Playwright E2E (`e2e-tests-studio`) only when MSW can't model it.

Hand off UI changes with mobile/tablet/desktop screenshots. Keep DS consistency and existing APIs.
Typography: DS tokens only (`Txt` variants, `text-ui-*` / `text-header-*`); no `text-xs/sm/…` or
arbitrary `text-[Npx]` (lint-enforced). No new `asChild`; prefer Base UI's `render` prop.
