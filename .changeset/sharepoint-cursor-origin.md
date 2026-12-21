---
'@mastra/connect': patch
---

Fixed the SharePoint `list_list_content_types` tool following a `cursor` on another host. A cursor like `https://graph.microsoft.com.evil.com/...` passed the old prefix check; the tool now only follows Microsoft Graph next-page links and rejects anything else.
