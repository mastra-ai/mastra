---
'@mastra/client-js': patch
---

Fixed client tool failures so the model always gets the error message. Tools that threw an error with its own text format, such as a `MastraError`, sent JSON to the model instead, and that JSON could leave the message out.
