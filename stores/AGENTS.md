Durability tiers: `stores/TIERS.md`. What users see: `docs/src/content/en/reference/storage/compatibility.mdx`

- Add every new durability capability of the memory or workflows domain to all tier 1 adapters, with its shared tests running for each
- When you fix a bug in one adapter, check all the others and fix it wherever it exists
- Tier 2 adapters get fixes. New capabilities are optional
- When an adapter gains or loses a feature in the compatibility table, update the table in the same PR
- `createTestSuite` skips a capability the store reports as unsupported, and some suites must be called separately. Check that the tests of a new capability ran
