---
'@mastra/factory': patch
---

Factory web activity telemetry now sends `factory_web_activity` through the shared `@mastra/core` client with the anonymous install ID and deployment tags. It is captured for authenticated users of any auth provider instead of only `mastra-studio`, and `platform_user_id` is no longer sent. The shared `MASTRA_TELEMETRY_DISABLED` opt-out disables collection.
