---
'mastra': patch
---

`mastra api` observability commands (`trace`, `span`, `log`, `score`, `metric`, `feedback`) now query your local `mastra dev` server at http://localhost:4111 when it is running and the project has no hosted configuration. Projects linked with `.mastra-project.json`, or with `MASTRA_PROJECT_ID`, `MASTRA_PLATFORM_ACCESS_TOKEN`, or `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT` set (in the environment or `.env`), or called with an `X-Mastra-Project-Id` header, still use hosted observability. When hosted observability returns 401 or 403, the error now suggests retrying with `--url http://localhost:4111` or logging in and linking the project.

For example, in an unlinked project with `mastra dev` running, this now lists local traces:

```bash
mastra api trace list
```
