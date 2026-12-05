# Deploy to Mastra Platform

1. Connect the project repository to Mastra Platform and attach Turso, Neon, or Postgres to the target environment. Turso supplies `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. Neon and Postgres supply `DATABASE_URL`. If both storage drivers are configured, set `DATABASE_PROVIDER` to `turso`, `neon`, or `postgres` to choose one. [Managed database setup](https://mastra.ai/docs/mastra-platform/database).
2. Set `OPENAI_API_KEY`, `POSTHOG_PROJECT_API_KEY`, and `POSTHOG_HOST`, and configure unique values for `DEMO_ALICE_TOKEN`, `DEMO_BOB_TOKEN`, and `DEMO_CHARLIE_TOKEN` as secrets. Apply the [PostHog flag rules](posthog-setup.md). Set `BETA_CRITICAL_REQUEST_TIMEOUT_MS` and `BETA_CRITICAL_MAX_AGE_MS` if you need to override the [default policy](rollout-and-rollback.md#measure-kill-switch-propagation).
3. Enable Platform observability. The metrics exporter uses the Platform-provided `MASTRA_PROJECT_ID` and `MASTRA_PLATFORM_ACCESS_TOKEN`. [System environment variables](https://mastra.ai/docs/mastra-platform/system-environment-variables).
4. In the project dashboard, select **Deploy from GitHub** and deploy the Server target. Test the Server URL with an authenticated `POST /demo/support` request. The Studio profile selector and native demo execution routes are restricted to loopback development. [Mastra Platform deployment](https://mastra.ai/docs/mastra-platform/deploy/github).

To test a production build locally, set `DATABASE_PROVIDER=local` in `.env`, run `npm run build`, then run `npm run start`. Set `MASTRA_STORAGE_URL` to an absolute `file:` URL to reuse an existing LibSQL database.

## Verify persistence and telemetry

To check restart persistence, run `node scripts/checkpoint-demo.mjs start` from a trusted process configured with the deployed environment's managed database and flags. Save the run ID and the assignment. Restart the deployment, then run `node scripts/checkpoint-demo.mjs inspect <runId>` from a fresh trusted process against the same database. Compare the saved assignment before resuming the run.

After exercising the deployed endpoint, open Platform observability and query the following metrics over the request window. [Mastra custom metrics](https://mastra.ai/blog/introducing-custom-metrics).

| What to inspect                                         | Metric                                                      | Group by                                                                  |
| ------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------- |
| Execution count and duration by agent and model variant | `support_release_executions`, `support_release_duration_ms` | `release_agent`, `release_experimentalModel_value`                        |
| Entry permit decisions                                  | `support_release_critical_decisions`                        | `release_boundary`, `release_critical_outcome`, `release_critical_reason` |
| Protected action outcomes                               | `support_protected_actions`                                 | `release_workflow`, `release_checkpoint`, `release_action`                |

Local storage retains filtered Mastra traces. PostHog receives filtered AI traces and separate flag exposure events for accepted experiment assignments. Trace exports filter support text, full snapshots, bearer tokens, and profile and organization IDs. The PostHog exposure event uses the evaluated user's distinct ID for experiment attribution. Metrics use the native Mastra API and export through `MastraPlatformExporter` when configured. Delivery is best effort, so verify the records in the destination you are using.
