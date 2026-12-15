---
'@mastra/core': patch
---

Fixed `ToolSearchProcessor` with `injectCatalog: true` steering models into calling catalog tools before they were loaded. The auto-load catalog no longer says listed tools can be called now; it tells the model to call `search_tools` first. When a model calls a tool that isn't loaded, the error now says to call `load_tool` or `search_tools` first when those tools are available. Fixes #32956.
