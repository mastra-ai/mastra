---
'@mastra/platform': minor
---

Added `project.getObservabilityMiddleware()`, which lets `mastra dev` Studio show the traces, scores, metrics, logs, and feedback your app sends to Mastra Platform, without storing observability locally.

```ts
const project = new MastraProject();

export const mastra = new Mastra({
  observability: new Observability({
    configs: { default: { serviceName: 'mastra', exporters: [new MastraPlatformExporter()] } },
  }),
  server: { middleware: [project.getObservabilityMiddleware()] },
});
```

Studio's observability requests are answered from the project with its access token, scoped to the app's environment. Scores, feedback, and annotations written in local Studio change the project's data; deleting traces isn't supported. Only requests to a loopback host from the same origin are answered. The middleware only runs under `mastra dev`, because server middleware runs before server authentication.
