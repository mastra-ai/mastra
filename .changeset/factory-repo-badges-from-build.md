---
'@mastra/factory': patch
---

Repository build badges now come from the environment build's log when the build finishes, instead of from whichever session booted next. A repository whose steps were all cached keeps its earlier badge. A failed setup command's badge now says how it exited and shows its last lines of output, for example `Setup command exited with code 1: cat: site.config.json: No such file or directory`, with a link that opens the build log at that repository's step.
