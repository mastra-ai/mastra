---
'@mastra/code-sdk': patch
---

Fixed three problems in the ACP server:

- Read-only tools such as `view`, `find_files` and `search_content` no longer ask for approval.
- Denied tool calls are now reported as failed.
- Text from successive assistant messages in one turn is now separated by a blank line.
