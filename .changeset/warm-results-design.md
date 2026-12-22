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

- **Reads** (trace, span, score, feedback, metric and log lists, queries, aggregates and discovery) are answered by the reader. It gets only the params the route declares, and of the caller's headers only `accept`, so no credential for your app reaches it. A `scorerId`, `feedbackType` or `level` filter is sent as repeated query params (`?scorerId=a&scorerId=b`), even with one value. If the reader answers with another error, the app keeps its status and passes a JSON body on, without the reader's other headers such as `set-cookie`; any other body (such as an HTML error page) is replaced with the app's own JSON error. A `.` or `..` path param answers 400, so it can't point the reader at a path outside the route's. If the reader's credentials are refused (401 or 403), the app answers 502, so Studio doesn't report an expired session.
- **Writes** (adding scores and feedback) run the app's own route: they're written to the app's observability store and handed to the exporters, and feedback records the signed-in user as its author. The reader never sees them.
- **Deletes, trace scoring, replacing feedback and updating its review status** answer 501 with code `OBSERVABILITY_READER_UNSUPPORTED` while a reader is configured, since the reader only reads and the app's own store isn't what it returns.

The POST observability query, aggregate, breakdown, timeseries, percentiles and trace query discovery routes now ignore query params, with or without a reader: send their input in the body. Before, a query param could fill a body field the caller left out, unvalidated.

With a reader, the trace list routes answer 501 with code `OBSERVABILITY_READER_UNSUPPORTED` to the legacy `dateRange` and `name` filters (sent by client-js's deprecated `getTraces()`), rather than an unfiltered list: use `startedAt`, and `entityId` with `entityType`. Without a reader, they work as before.

Reads scoped by the reserved `organizationId` request-context key answer 501 with code `OBSERVABILITY_READER_UNSUPPORTED`, since the reader's source covers the whole project and can't filter by your app's tenants. With auth configured (`server.auth` or `studio.auth`), the reader only answers signed-in users, so the dev playground's auth bypass doesn't reach it. Without auth, it answers every caller, like the app's other routes, and logs a warning the first time.

The built-in MCP server lists its observability tools from the reader's capabilities, so its trace and span query tools are offered when the reader answers them. If the reader doesn't answer within five seconds, the observability tools are left out of that listing, and the next listing asks the reader again. A listing without the `observability` and `observability_analytics` toolsets doesn't ask the reader.
