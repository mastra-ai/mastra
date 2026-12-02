---
'@mastra/server': patch
---

The SSO login and callback routes now resolve the post-login redirect against the request origin before using it. Paths that resolve to another host, and targets that are neither a path nor an http(s) URL, fall back to `/`.
