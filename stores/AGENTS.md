Support tiers and known gaps: `scripts/adapter-tiers.ts`

- Add a new memory or workflows feature to every tier 1 storage, not only Postgres and LibSQL
- When you fix a bug in one storage, check the others for it, tier 2 included
- If a tier 1 storage can't get a feature yet, add it to `KNOWN_GAPS` with the reason and a Linear issue
- Run the shared tests of `stores/_test-utils` for the feature in every storage that has it

`pnpm check:adapter-tiers` from the root fails when a tier 1 storage lacks a capability or skips the shared tests. It needs no database
