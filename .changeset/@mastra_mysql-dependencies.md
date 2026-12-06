---
'@mastra/mysql': patch
---

dependencies updates:

- Updated dependency [`mysql2@^3.26.0` ↗︎](https://www.npmjs.com/package/mysql2/v/3.26.0) (from `^3.24.6`, in `dependencies`)

`MySQLStore` accepts a new `allowPublicKeyRetrieval` option. mysql2 3.26.0 only fetches the server's RSA public key over a connection without TLS when a connection opts in, and MySQL 8 needs that key to log in with `caching_sha2_password`, so it stays enabled unless you set it to `false`. Set `allowPublicKeyRetrieval: false` when the connection uses SSL.
