---
'@mastra/factory': minor
'@mastra/playground-ui': patch
---

Added GitHub security advisories as a Factory card source. Hosts can file a repository's advisories as cards with `createSecurityAdvisorySync` and `SecurityAdvisoryRules`, and route them to a board like any other source. Advisory cards are untrusted, because anyone can report one.
