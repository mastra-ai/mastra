Tier 1 pubsubs: Redis Streams and Valkey Streams. Google Cloud Pub/Sub is tier 2: it gets fixes, new features are optional

- Add a new capability to both tier 1 pubsubs. They share no tests, so add the tests to both
- When you fix a bug in one pubsub, check the others for it, tier 2 included
