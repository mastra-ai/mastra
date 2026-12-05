# Deploy to Mastra Platform

1. Click **Deploy to Mastra Platform** in the published README and create a project from the template.
2. Attach Turso, Neon, or Postgres to the target environment. Mastra supplies `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` for Turso or `DATABASE_URL` for Neon and Postgres. If both drivers are configured, select one with `DATABASE_PROVIDER=turso`, `neon`, or `postgres`. [Managed database setup](https://mastra.ai/docs/mastra-platform/database).
3. Add the provider settings and set `DEMO_ALICE_TOKEN`, `DEMO_BOB_TOKEN`, and `DEMO_CHARLIE_TOKEN` to distinct secrets in the deployment environment. Configure the demo flags in the same PostHog project. [Provider credentials](../README.md#prerequisites), [PostHog flag rules](posthog-setup.md).
4. Once storage and variables are ready, deploy or restart the Server to apply the settings. Send `POST /demo/support` to the Server URL with one of the deployed bearer tokens. The Studio profile selector is available in local development. [HTTP request format](support-demo.md#call-the-http-endpoint).

To test a production build locally, set `DATABASE_PROVIDER=local` in `.env`, run `npm run build`, then run `npm run start`.

## Verify persistence and telemetry

Use the checkpoint walkthrough's `start` and `inspect` steps to check persistence. Run both commands against the deployed database from a process that can reach it, restarting the Server between commands. Compare the saved assignment for the same run ID. [Checkpoint walkthrough](rollout-and-rollback.md#stop-a-suspended-beta-workflow-at-a-checkpoint).

To query the release metrics, enable Platform observability and send a few authenticated requests. The metrics exporter uses the Platform-provided `MASTRA_PROJECT_ID` and `MASTRA_PLATFORM_ACCESS_TOKEN`. [System environment variables](https://mastra.ai/docs/mastra-platform/system-environment-variables).

| What to inspect              | Metric                                                      | Group by                                                                  |
| ---------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------- |
| Execution count and duration | `support_release_executions`, `support_release_duration_ms` | `release_agent`, `release_experimentalModel_value`                        |
| Entry permit decisions       | `support_release_critical_decisions`                        | `release_boundary`, `release_critical_outcome`, `release_critical_reason` |
| Protected action outcomes    | `support_protected_actions`                                 | `release_workflow`, `release_checkpoint`, `release_action`                |

Mastra storage and PostHog receive filtered traces. Those traces exclude support text, full assignments, bearer tokens, and profile and organization IDs. PostHog records a separate exposure event with the user's distinct ID when a run consumes an experiment assignment.
