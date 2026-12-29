# Pubsub durability tiers

The tiers are about durability of event delivery. They say nothing about other features.

## Tier 1

Every new durability capability must be added to all of these.

- Redis Streams
- Valkey Streams

## Tier 2

These get fixes, and new durability capabilities are optional.

- Google Cloud Pub/Sub
