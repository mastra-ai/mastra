---
'@mastra/mysql': minor
---

Added `allowPublicKeyRetrieval` and `serverPublicKey` to `MySQLStore`, and upgraded mysql2 to 3.27.

mysql2 3.27 no longer fetches the server's RSA public key over a connection without SSL. On MySQL 8 and later, whose default `caching_sha2_password` authentication needs that key, connecting without SSL can now fail with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`. Until now `ssl` was the only way around it from `MySQLStore`. You can now pass the server's trusted key, or allow fetching it on a network you trust:

```ts
// Before: connecting without SSL could fail with PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED
new MySQLStore({ id: 'mysql', host, user, password, database });

// After
new MySQLStore({ id: 'mysql', host, user, password, database, serverPublicKey: process.env.MYSQL_PUBLIC_KEY });
new MySQLStore({ id: 'mysql', host, user, password, database, allowPublicKeyRetrieval: true });
new MySQLStore({ id: 'mysql', connectionString: 'mysql://user:pass@host:3306/mastra?allowPublicKeyRetrieval=true' });
```

Also fixed `ssl: true` being ignored when `MySQLStore` is created with a `connectionString`, which left those connections without TLS.
