---
---

After merging main (lock file maintenance #32819), the 2026-12-14 pass re-applies this branch's lockfile-only bumps to the root lockfile: @fastify/busboy 3.2.7, @upstash/redis 1.41.1, es-toolkit 1.54.0, mssql 12.8.4, tedious 20.4.4, mysql2 3.26.6, tinyexec 1.5.1, systeminformation 5.33.34, websocket-driver 0.8.3 (firebase path), brace-expansion 1.1.22 / 2.1.8 / 5.1.4 and @hono/node-server 2.1.11. It also moves @microsoft/teams.apps from 2.2.0 to 2.3.0 (Aikido critical, fixed in 2.2.2), @azure/msal-node from 7.1.2 to 7.2.4, and form-data from 4.0.6 to 4.0.7 in the root, longmemeval and three template lockfiles. All moves stay inside the ranges the parents already declare. No published package changes.
