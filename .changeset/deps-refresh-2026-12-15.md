---
---

Move fastify from 5.12.8 to 5.12.9 (Aikido high, fixed in 5.12.9). In the root lockfile it's a lockfile-only bump inside the `^5` range that @mastra/fastify, @mastra/inngest and inngest declare. The private otel-bridge agent-hub example pins fastify exactly, so its pin and lockfile move to 5.12.9. No published package changes.
