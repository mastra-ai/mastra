# Deploy to Mastra Platform

Use the button below to deploy to Mastra Platform, or use the CLI from the template directory.

<a class="inline-block mt-3" href="https://projects.mastra.ai/~/projects/create/https:/github.com/mastra-ai/template-agent-feature-flags" aria-label="Deploy to Mastra Platform"><img src="https://svgbutton.com/v1/button.svg?paddingX=2&paddingY=2" alt="Deploy to Mastra Platform" width="114" height="38" /></a>

## Configure the target environment

1. Attach a managed database and wait for it to be ready. Set `DATABASE_PROVIDER` to the matching provider.

   | Provider   | Variables supplied by Platform           |
   | ---------- | ---------------------------------------- |
   | `turso`    | `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` |
   | `neon`     | `DATABASE_URL`                           |
   | `postgres` | `DATABASE_URL`                           |

   Managed Postgres is accessible from the deployed server's private network. For a Turso database you manage, keep the token in `TURSO_AUTH_TOKEN` and leave `authToken` out of the URL. [Hosted databases](https://mastra.ai/docs/mastra-platform/database).

2. Add `OPENAI_API_KEY`, `POSTHOG_PROJECT_API_KEY`, and three distinct secrets for `DEMO_ALICE_TOKEN`, `DEMO_BOB_TOKEN`, and `DEMO_CHARLIE_TOKEN`. Set `POSTHOG_HOST` for your PostHog region and configure the demo flags in that project. [PostHog setup](posthog-setup.md).
3. Enable Platform observability. Platform supplies the runtime identity and access token used by the metrics exporter. [System environment variables](https://mastra.ai/docs/mastra-platform/system-environment-variables).

## Deploy from a local checkout

From the template directory, use Node 24 and set `PLATFORM_ORG_ID` and `PLATFORM_PROJECT_ID` to your organization and project IDs. If you need serverless compute, select it in Platform before deploying. This example creates a US staging environment with Turso. Use `--region eu` for an EU environment.

```sh
npm install
npx mastra auth login
MASTRA_ORG_ID="$PLATFORM_ORG_ID" npx mastra env create staging --project "$PLATFORM_PROJECT_ID" --region us
MASTRA_ORG_ID="$PLATFORM_ORG_ID" npx mastra env db create staging --project "$PLATFORM_PROJECT_ID" --kind turso
```

Configure the environment as described above. From a clean checkout without a local `.env` or `.env.staging`, run the deploy command below to use the saved environment settings. If your checkout has a local `.env`, add `--env-file .env.platform` and use a Git-ignored file containing only staging configuration. Local env file values can override saved settings. [CLI deployment options](https://mastra.ai/reference/cli/mastra#mastra-deploy).

```sh
npx mastra deploy --org "$PLATFORM_ORG_ID" --project "$PLATFORM_PROJECT_ID" --env staging
```

Confirm the active deployment and database attachment in Platform. Set `SERVER_URL` to the deployment's **Server URL** and run the HTTP demo with `DEMO_PROFILE=Alice` and the deployed Alice token. Record the deployment ID, source revision, and database provider. [HTTP demo](support-demo.md#call-the-http-endpoint).

## Verify persistence across an application restart

Use a trusted runner in the deployed runtime with the deployed source, configuration, and database. If the service offers no runtime shell, use a temporary startup probe in the deployed process to suspend and resume the same run across the restart. Record the check as pending if neither path is available.

1. With Alice's beta assignment and permit enabled, run `node scripts/checkpoint-demo.mjs start` and save the suspended run ID and assignment. [Checkpoint command](rollout-and-rollback.md#stop-a-suspended-beta-workflow-at-a-checkpoint).
2. Restart the staging service and wait for the same deployment to return to running. Confirm the HTTP demo still works.

   ```sh
   MASTRA_ORG_ID="$PLATFORM_ORG_ID" npx mastra env restart staging --project "$PLATFORM_PROJECT_ID"
   ```

3. Back in the trusted runtime, run `node scripts/checkpoint-demo.mjs inspect "$RUN_ID"` with the saved ID. Confirm the run is still suspended with the original assignment.
4. Keep the permit enabled and run `node scripts/checkpoint-demo.mjs resume "$RUN_ID"`. Inspect again and confirm native status `success`, the same assignment, and an audit with `checkpoint` set to `workflow-response` and `action` set to `completed`.

Automatic restart of interrupted active support runs is disabled. Inspect an interrupted run before starting a replacement.

## Query native release metrics

Sign in with `npx mastra auth login`. For unattended queries, set an organization-scoped `MASTRA_PLATFORM_ACCESS_TOKEN` in the query process. [Metrics API authentication](https://mastra.ai/docs/mastra-platform/api#metrics-api).

Send a known number of successful HTTP demo requests in an isolated UTC time window. Use an isolated project or apply an environment filter supported by your metric records. Replace the example timestamps with your window and use `https://observability.eu.mastra.ai` for EU telemetry.

```sh
MASTRA_PROJECT_ID="$PLATFORM_PROJECT_ID" \
  npx mastra api --url https://observability.mastra.ai \
  --header "X-Mastra-Organization-Id: $PLATFORM_ORG_ID" \
  metric aggregate '{"name":["support_release_executions"],"aggregation":"sum","filters":{"serviceName":"agent-feature-flags","timestamp":{"start":"2026-12-05T12:00:00Z","end":"2026-12-05T12:10:00Z"},"labels":{"release_outcome":"success"}}}'
```

After ingestion, the sum should match the successful request count in the query window. [Metric filters](https://mastra.ai/reference/observability/metrics/queries#filters).

| Metric                                                      | Filter or group by                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------- |
| `support_release_executions`, `support_release_duration_ms` | `release_agent`, `release_experimentalModel_value`, `release_outcome`     |
| `support_release_critical_decisions`                        | `release_boundary`, `release_critical_outcome`, `release_critical_reason` |
| `support_release_critical_duration_ms`                      | `release_boundary`, `release_critical_outcome`, `release_critical_reason` |
| `support_protected_actions`                                 | `release_workflow`, `release_checkpoint`, `release_action`                |

Suspension skips the execution count and duration. A protected stop records `release_outcome=blocked`. Platform receives the custom metrics and the attached database stores workflow state. Local development stores filtered traces in LibSQL by default.
