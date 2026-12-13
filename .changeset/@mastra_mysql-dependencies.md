---
'@mastra/mysql': minor
---

dependencies updates:

- Updated dependency [`mysql2@^3.26.0` ↗︎](https://www.npmjs.com/package/mysql2/v/3.26.0) (from `^3.24.6`, in `dependencies`)

`MySQLStore` accepts a new `allowPublicKeyRetrieval` option, off by default. mysql2 3.26.0 stopped fetching the server's RSA public key over a connection without TLS unless a connection opts in, because the key arrives unauthenticated and a rogue server or an on-path attacker can substitute their own and recover the password. MySQL 8 signs in with `caching_sha2_password`, so a connection without TLS that needs full authentication now fails with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`.

```ts
// Before: logging in without TLS asked the server for its RSA public key.
const storage = new MySQLStore({
  host: 'localhost',
  user: 'mastra',
  password: process.env.MYSQL_PASSWORD,
  database: 'mastra',
});
```

```ts
// After: a network you trust can opt back in.
const storage = new MySQLStore({
  host: 'localhost',
  user: 'mastra',
  password: process.env.MYSQL_PASSWORD,
  database: 'mastra',
  allowPublicKeyRetrieval: true,
});
```

Enable `ssl` instead where you can. TLS connections skip the check either way.

The option is read from the `MySQLStore` config only. A `allowPublicKeyRetrieval=true` query parameter in `connectionString` is ignored, so a connection-string config has to pass the option alongside it.
