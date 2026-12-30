---
'@mastra/platform': minor
---

Added `project.getObservabilityReader()`, so your self-hosted app's Studio can show the traces, scores, metrics, logs and feedback your app sends to a Mastra Platform project. It works under `mastra dev` and in deployed apps, on every server adapter, and follows your app's auth.

```ts
const project = new MastraProject();

export const mastra = new Mastra({
  observability: new Observability({
    configs: { default: { serviceName: 'mastra', exporters: [new MastraPlatformExporter()] } },
    reader: project.getObservabilityReader(),
  }),
  server: { auth: myAuthProvider },
});
```

The reader only answers reads:

- Scores and feedback added in Studio are written to the app's observability store and reach the project through `MastraPlatformExporter`, up to five seconds later. Without `storage`, Mastra's in-memory store handles this; a `storage` without an observability domain makes these writes fail. With `contextMode: 'resolve'`, they answer 404 `TRACE_NOT_FOUND` for traces only the project has.
- Deleting scores, feedback or traces, scoring traces, replacing feedback and updating its review status from Studio answer 501 (`OBSERVABILITY_READER_UNSUPPORTED`). Studio still shows the feedback delete and mark-reviewed actions, which get the 501.
- Feedback read from the project has no `author`.
- The legacy `/api/scores` and `/api/logs` routes still read the app's storage.
- Reads scoped by the reserved `organizationId` request-context key answer 501 (`OBSERVABILITY_READER_UNSUPPORTED`): the project can't filter by your app's tenants.
- Results default to the app's environment, but anyone who may read observability can read every environment in the project.
- The project validates reads with its own `@mastra/core` version, so a filter newer than the project's is rejected or ignored until it updates.
- With auth configured, it only answers signed-in users. Without auth (neither `server.auth` nor `studio.auth`), it answers every caller, so anyone who can reach your app can read the whole project: set `server.auth` before exposing it.
