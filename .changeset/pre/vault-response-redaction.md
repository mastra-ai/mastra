---
'@mastra/core': patch
---

Vault now removes the credential it sent from API responses, so an API that echoes a key back cannot leak it to a tool or model. Matches in the body, headers and status text become `[vault:redacted]`, including JSON, URL, form, HTML and base64 forms. Streaming responses still stream.

Values shorter than 4 characters are not removed. `ctx.vault.fetch` returns 502 for a response whose content encoding it cannot read. The proxy path, `vault.fetch({ token, request })`, passes those bodies through still encoded and without checking them.
