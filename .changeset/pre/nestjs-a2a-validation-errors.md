---
'@mastra/nestjs': patch
---

Fixed A2A error responses in the NestJS adapter. Unknown methods, invalid params and invalid requests now return the matching JSON-RPC error code with the request ID, instead of always reporting a parse error. Malformed JSON now returns a JSON-RPC parse error instead of a plain 400. Custom `onValidationError` hooks now also receive the request body that failed validation.
