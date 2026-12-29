Durability tiers: `pubsub/TIERS.md`. What users see: the "Choosing a backend" table in `docs/src/content/en/docs/server/pubsub.mdx`

- Add every new event delivery capability to all tier 1 adapters, with its shared tests running for each
- When you fix a bug in one adapter, check all the others and fix it wherever it exists
- Tier 2 adapters get fixes. New capabilities are optional
- When an adapter gains or loses a feature in the table, update the table in the same PR
