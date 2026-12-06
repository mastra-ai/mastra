---
'@mastra/mysql': patch
---

dependencies updates:

- Updated dependency [`mysql2@^3.26.0` ↗︎](https://www.npmjs.com/package/mysql2/v/3.26.0) (from `^3.24.6`, in `dependencies`)

`MySQLStore` accepts a new `allowPublicKeyRetrieval` option, off by default. mysql2 3.26.0 stopped fetching the server's RSA public key over a connection without TLS unless a connection opts in, because the key arrives unauthenticated and a rogue server or an on-path attacker can substitute their own and recover the password. MySQL 8 signs in with `caching_sha2_password`, so a connection without TLS that needs full authentication now fails with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`. Enable `ssl` instead where you can. On a network you trust, set `allowPublicKeyRetrieval: true` to keep the previous behaviour.
