---
'@mastra/server': minor
---

Observability read routes now use the reader configured with `new Observability({ reader })`, after the server's auth and permission checks:

```ts
new Observability({
  configs: { default: { serviceName: 'mastra', exporters: [new MastraPlatformExporter()] } },
  reader: project.getObservabilityReader(),
});
```

- **Reads** (trace, span, score, feedback, metric and log lists, queries, aggregates and discovery) are answered by the reader. It gets only the params the route declares, and of the caller's headers only `accept`, so no credential for your app reaches it. Feedback it returns gets its `author` from your app's auth provider, like local feedback.
- **Writes** (adding scores and feedback, replacing feedback, updating its review status) run the app's own route: they're written to the app's observability store as the signed-in user, with the usual ownership checks, and handed to the exporters. The reader never sees them.
- **Deletes and trace scoring** answer 501 with code `OBSERVABILITY_READER_UNSUPPORTED` while a reader is configured, so the app doesn't report a delete it can't make in the reader's data.

Reads scoped by the reserved `organizationId` request-context key answer 501 with code `OBSERVABILITY_READER_UNSUPPORTED`, since the reader's source covers the whole project and can't filter by your app's tenants. Without `server.auth`, the reader only answers Studio at `localhost` under `mastra dev`; a built app answers 403.
