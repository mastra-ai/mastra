---
'@mastra/core': patch
---

Fixed concise model-error log lines leaking the provider's explanation into the message string. Providers can echo submitted text (for example a content-filter error quoting the prompt), and because it was part of the message, a logger's structured-field redaction could not remove it. The ERROR/WARN line now carries only the status, error code, request id and run id, and the provider's explanation is passed as a separate `{ reason }` argument that your logger can redact.
