---
'@mastra/client-js': patch
'@mastra/factory': patch
'@mastra/react': patch
'@mastra/playground-ui': patch
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
---

Factory now loads card and run counts together on New session. The activity chart refreshes once a minute while visible and shows exact counts even above 4,000 runs on PostgreSQL and LibSQL.
