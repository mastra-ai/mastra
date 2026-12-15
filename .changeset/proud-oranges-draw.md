---
'@mastra/platform': minor
---

Added `project.getObservabilityReader()`, so your app's Studio can show the traces, scores, metrics, logs and feedback your app sends to a Mastra Platform project, without local observability storage. It works under `mastra dev` and in deployed apps, on every server adapter, behind your server auth.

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

Without `server.auth`, it only answers Studio at `localhost` under `mastra dev`. Results default to the app's environment, but anyone who may read observability can read every environment in the project. Scores and feedback written in Studio change the project's data; deleting traces isn't supported, and scoring traces from Studio isn't supported yet (501).
