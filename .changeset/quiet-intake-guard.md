---
'@mastra/factory': minor
---

Only organization admins can now change a Factory's intake settings: which sources each service syncs (`PUT /web/intake/config`) and which project each source feeds (`PUT` and `DELETE /web/intake/bindings`). Members who could change these before now get `403 { "error": "organization_admin_required" }`, and Settings › Work Intake tells them only admins can change it. Members can still read the intake config, bindings and sources, as before. Intake routes already needed an admin; this brings the rest of intake in line with them.
