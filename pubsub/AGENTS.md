Support tiers and known gaps: `scripts/adapter-tiers.ts`

- Add a new feature to both Redis Streams and Valkey Streams
- When you fix a bug in one pubsub, check the others for it, Google Cloud Pub/Sub included
- They share no tests, so port the tests too
- If a tier 1 pubsub can't get a feature yet, add it to `KNOWN_GAPS` with the reason and a Linear issue. No check covers pubsubs, so remove the entry yourself when the feature lands
