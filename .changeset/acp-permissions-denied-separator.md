---
'@mastra/code-sdk': patch
---

Fixed three issues in the ACP server: read-only tools such as `view`, `find_files` and `search_content` no longer ask for approval, denied tool calls are reported as failed instead of completed, and text from successive assistant messages in one turn is separated by a blank line instead of running together.
