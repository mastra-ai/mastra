---
'mastra': patch
---

`mastra env` commands now work with an organization API key. With `MASTRA_API_TOKEN` and `MASTRA_ORG_ID` set, they failed with "No organizations found." because an API key can't list organizations; they now use `MASTRA_ORG_ID`. Errors from Mastra Platform show the reason it gave (for example `Thread not found (HTTP 404)`) instead of the raw response, and malformed option values such as `--viewport 12by7` print a one-line error instead of a stack trace.
