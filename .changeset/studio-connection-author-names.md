---
'@mastra/server': minor
'@mastra/client-js': minor
---

The integration connections list now shows admins each connection owner's name and avatar instead of a raw user ID. When the configured auth provider can look users up, `GET /tool-providers/:providerId/connections` adds an optional `author` object (`id`, `name`, `email`, `avatarUrl`) to each connection for admin callers. Non-admins never receive it, and connections whose owner can't be resolved keep only `authorId`.
