---
'@mastra/deployer': patch
---

Fixed Studio returning 404 on refresh for routes whose client-side segments contain a dot, such as `/agents/lead.agent` or `/workflows/billing.v2/graph`. Those routes now serve the Studio app shell, real files nested anywhere in the Studio build are still served, and a missing file still returns 404 — under `/assets/`, at the top level, under hidden folders, and for a path whose last segment names a file type, such as `/agents/report.csv`.
