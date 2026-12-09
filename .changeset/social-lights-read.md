---
'@mastra/redis': minor
---

Upgraded the `redis` client to version 6, which fixes replies being matched to the wrong command after the connection to Redis was reset.

**Breaking:** a `client` you pass to `RedisStore` must now come from `redis` 6.

**Breaking:** with `connectionString` or `host`, `RedisStore` now connects with protocol version 3 (RESP3), which needs Redis 6 or later. For an older server, or a proxy that rejects the `HELLO 3` handshake, pass your own client:

```ts
import { RedisStore } from '@mastra/redis';
import { createClient } from 'redis'; // "redis": "^6.4.0"

const client = createClient({ url: process.env.REDIS_URL, RESP: 2 });
await client.connect();

const storage = new RedisStore({ id: 'redis-storage', client });
```

**Breaking:** a storage call that waits more than 5 seconds to be sent, for example while the client reconnects, now fails instead of waiting. This is the `redis` 6 default `commandOptions.timeout`. To keep the old behavior, pass your own client created with `commandOptions: { timeout: undefined }`.

The `client` option now accepts a client from `createClient()` without a type cast.
