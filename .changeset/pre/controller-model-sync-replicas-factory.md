---
'@mastra/factory': patch
---

Fixed switching a session's model when the session is not running on the server that gets the request. The choice is now saved on the thread and used on its next run, instead of failing with `session_not_running`. Fixes [#33154](https://github.com/mastra-ai/mastra/issues/33154).
