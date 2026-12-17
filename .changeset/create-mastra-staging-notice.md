---
'mastra': patch
'create-mastra': patch
---

`create-mastra` now says where your project will appear while it is being set up. The project is prepared in a temporary folder and moved to `./<name>` only after dependencies install, so tools and coding agents that check `./<name>` mid-install no longer find an empty directory without explanation:

```
●  Preparing files in a temporary folder. Your project will appear at ./demo when setup finishes.
```
