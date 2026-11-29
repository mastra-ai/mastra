---
'@mastra/deployer': patch
---

Fixed Studio returning 404 on refresh for routes whose client-side segments contain a dot, such as `/agents/lead.agent` or `/workflows/billing.v2/graph`. Dotted routes now serve the Studio app shell, while missing static assets still return 404.
