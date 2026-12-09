---
'@mastra/factory': minor
---

The Factory MCP server now lives at `https://<your-factory>/api/mcp`, the URL MCP clients expect from a Mastra app, in place of Mastra's built-in MCP server. A Factory no longer serves the built-in server while its own is on.

The old `https://<your-factory>/mcp` URL redirects to the new one, and tokens issued for it are still accepted, so connected clients keep working. Register `https://<your-factory>/api/mcp` as a Resource Indicator on your authorization server so new clients can sign in.

Clients that can't sign in with OAuth can also send a Platform API key in a static header, as they could with the built-in server:

```sh
claude mcp add --transport http factory https://<your-factory>/api/mcp --header "Authorization: Bearer <api-key>"
```
