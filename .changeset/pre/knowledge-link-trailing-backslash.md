---
'@mastra/core': patch
---

Fixed knowledge links losing their label when a link was rewritten to a page whose key ends in `\`. The rewritten link used to read the label's `|` as escaped, so it pointed at the wrong ref.
