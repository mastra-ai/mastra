---
'mastra': patch
---

Updated the response schema for `mastra api factory session get` to include `capabilities.rebaseChangeRequest` when the caller can rebase a GitLab merge request.

For example, read a session and check the capability in its JSON response.

```sh
mastra api factory session get "$SESSION_ID"
```

```json
{ "data": { "session": { "capabilities": { "rebaseChangeRequest": true } } } }
```

The field is omitted when the action is unavailable.
