---
'mastra': minor
---

Added `mastra api factory memory get|model|thresholds|attachments` to read and change Factory memory settings, and the selected organization is now sent with them.

```bash
mastra api factory memory thresholds '{"observationThreshold":30000}'
mastra api factory memory get '{"factoryId":"<project-id>"}'
```
