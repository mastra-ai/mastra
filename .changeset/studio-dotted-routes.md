---
'@mastra/deployer': patch
---

Fixed Studio returning 404 on refresh for routes whose client-side segments contain a dot, such as `/agents/lead.agent`, `/workflows/billing.v2/graph` or an agent id that looks like a file (`/agents/release.json`). Dotted routes now serve the Studio app shell, real files nested anywhere in the Studio build are still served, and missing assets under `/assets/` or at the top level still return 404.
