---
'@mastra/factory': patch
---

Factory's `factory_web_activity` event now goes through Mastra's shared telemetry module.

- It's now reported for signed-in users of any auth provider, not only the Mastra platform, so self-hosted Factories are counted.
- `platform_user_id` is no longer sent. The distinct ID is the Factory server's anonymous install ID, so events count Factory installs, not people.
- The event still sends only whether it was a page view or an interaction, a page category, and the organization, project, deployment, and region when known.
- Opt out with `DO_NOT_TRACK=1`, `MASTRA_TELEMETRY_DISABLED=1`, or `mastra telemetry disable` on the server.

See [Telemetry: what Mastra tracks and why](https://mastra.ai/docs/telemetry) for what's sent.
