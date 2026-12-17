---
'@mastra/auth-firebase': minor
---

`@mastra/auth-firebase` now requires Node.js 24.12 or later, and `firebase-admin` is updated to 14.7.

`firebase-admin` accepts `@firebase/database-compat` `^2.1.4`, and releases from 2.1.8 on (with the `@firebase/*` packages they depend on) require Node.js 24.12. Fresh installs already pick those up, so the package's declared minimum now matches what it installs. If you run on Node.js 22, upgrade to Node.js 24.12 or later.
