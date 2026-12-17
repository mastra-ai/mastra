---
'@mastra/factory': minor
---

Only organization admins can now change a Factory's shared memory settings (observer and reflector models, thresholds, and attachment observation). These settings apply to every session the Factory pays for, so they now follow the same rule as the Factory's other settings. Members who could change them before get `403 { "error": "organization_admin_required" }`, and the Factory UI shows them the settings read-only. Everyone can still change their own personal memory settings.
