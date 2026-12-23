---
'@mastra/observability': minor
---

Added a `reader` option to `Observability`. A reader answers your app's observability reads (which Studio shows) from somewhere other than local storage, such as a Mastra Platform project. Scores and feedback added in Studio still go to the app's observability store and exporters.

```ts
new Observability({
  configs: { default: { serviceName: 'mastra', exporters: [new MastraPlatformExporter()] } },
  reader: project.getObservabilityReader(),
});
```
