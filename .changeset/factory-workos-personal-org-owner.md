---
'@mastra/factory': patch
---

With WorkOS, people can now change their own personal Factory's settings. When someone signs in without an organization, WorkOS makes them a personal one, but only as a plain member, so the Factory refused them its settings. The Factory now treats a member of their own personal organization as its owner. It recognises that organization by the user id and marker WorkOS gives it when making it. A viewer there still only reads, and anyone else's organization is unaffected.
