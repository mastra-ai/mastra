---
---

Updated hono to 4.13.28 (and the `hono-v5` test alias to 5.0.5) across the workspace, examples, templates and scripts. A HEAD request to a GET route that returns a streaming body now cancels that body, so the stream stops instead of running after the response is sent. Published packages are unchanged.
