---
'@mastra/platform': minor
---

Added read-only ways to inspect a hosted project's traces and resources from code.

**Traces and logs**: `project.getObservability()` reads the project's traces, spans and logs from its region. Map each region to its query service with `observabilityEndpoints` or `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS`.

```ts
const observability = await project.getObservability();
const { items, hasMore } = await observability.listTraces({ status: 'error' });
const trace = await observability.getTrace(items[0]!.traceId);
```

**Files**: `project.inspectFilesystem(filesystemId)` lists a file system's directories a page at a time and previews the start of a file, at most 256 KiB, without downloading the rest.

```ts
const files = await project.inspectFilesystem('bucket_123');
const { entries, nextCursor } = await files.listDirectory({ path: '/logs/' });
const preview = await files.readPreview({ path: '/logs/app.log' });
```

**Paging**: `project.sandboxes.listPage(environmentId, { page })` and `project.browsers.listPage(environmentId, { page })` read one page of sandboxes or browser sessions.
