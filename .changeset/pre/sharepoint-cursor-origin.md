---
'@mastra/connect': patch
---

Fixed the SharePoint `list_list_content_types` and `list_site_pages` tools following a `cursor` to another host or endpoint. Cursors like `https://graph.microsoft.com.evil.com/...` or ones with `..` path segments are now rejected; next-page cursors returned by the tools keep working.
