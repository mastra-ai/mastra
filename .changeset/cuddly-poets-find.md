---
'@mastra/core': patch
---

Fixed tool validation errors for JSON Schema tools so the model sees which argument is missing or has the wrong type, e.g. `- orderId: required` and `- limit: invalid_type (expected integer)`, instead of a bare `- root: invalid`. Models can now correct their tool calls instead of retrying blindly. Fixes #32643.
