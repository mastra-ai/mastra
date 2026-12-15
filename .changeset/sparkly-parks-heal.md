---
'@mastra/server': patch
---

Removed MCP Apps from the built-in MCP server. Trace and observability tools such as `get_trace`, `query_traces`, `list_logs`, and `analyze_metrics` now always return their JSON results, and `@mastra/server` no longer loads `@mastra/mcp-apps-components`, so you can uninstall it.
