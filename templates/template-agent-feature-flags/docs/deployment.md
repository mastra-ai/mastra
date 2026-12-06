# Deploy to Mastra Platform

Click **Deploy to Mastra Platform** in the published README to create a project from the published template. If the standalone template repository is not available yet, deploy the template directory from your local checkout with the CLI below. Keep the project, environment, region, deployed revision, deploy ID, and Server URL together in your verification notes.

## Configure the target environment

1. Attach Turso, Neon, or Postgres to the target environment. Mastra supplies `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` for Turso or `DATABASE_URL` for Neon and Postgres. Set `DATABASE_PROVIDER=turso`, `neon`, or `postgres` to select the matching driver. Neon and Postgres use the same PostgreSQL adapter and cannot both attach to one environment. If Turso and PostgreSQL are both configured, explicit selection is required. [Managed database setup](https://mastra.ai/docs/mastra-platform/database).
2. Store `OPENAI_API_KEY`, `POSTHOG_PROJECT_API_KEY`, and distinct `DEMO_ALICE_TOKEN`, `DEMO_BOB_TOKEN`, and `DEMO_CHARLIE_TOKEN` as secrets in that environment. Set `POSTHOG_HOST` to the correct ingestion region and configure the demo flags in that PostHog project. [Provider credentials](../README.md#prerequisites), [PostHog flag rules](posthog-setup.md).
3. Enable Platform observability. Let Platform inject its reserved runtime values, including `MASTRA_PROJECT_ID`, `MASTRA_PLATFORM_ACCESS_TOKEN`, and environment identity. Platform routes telemetry to the environment's residency region. Do not copy locally provisioned Platform values or deployment credentials into application secrets. Attached database credentials should also come from Platform. [System environment variables](https://mastra.ai/docs/mastra-platform/system-environment-variables), [observability regions](https://mastra.ai/docs/mastra-platform/deploy/regions#observability-co-location).

Managed Postgres is private to the deployed server's network. Use a trusted process within that network to connect. Turso and Neon support external connections when permitted by their access settings.

## Rotate a Turso token

Use a credential-free endpoint in `TURSO_DATABASE_URL` and store the token in `TURSO_AUTH_TOKEN`. The template rejects Turso URLs with an `authToken` query parameter.

To rotate credentials you manage, create a replacement token and update the `TURSO_AUTH_TOKEN` secret in the target environment. Restart or redeploy the application. Verify database reads and writes on the new process before revoking the old token. For an attached database, rotate through the system that supplies the environment credentials so the restarted application receives the updated `TURSO_AUTH_TOKEN`.

## Deploy from a local checkout

Use Node 24 and run from `templates/template-agent-feature-flags` in the Mastra checkout or the root of a generated template project. Create a project in Platform and verify the compute setting before the first deploy. For a serverless test, select **Serverless** and confirm Always-On is disabled. Platform also exposes a Server API operation to disable Always-On on a project created through the API. Set the organization and project IDs, then run the creation commands once for a new US `staging` environment with Turso. [Compute options](https://mastra.ai/pricing), [Server API](https://mastra.ai/docs/mastra-platform/api#server-api).

```sh
npm install
npx mastra auth login
export PLATFORM_ORG_ID='your-organization-id'
export PLATFORM_PROJECT_ID='your-project-id'
MASTRA_ORG_ID="$PLATFORM_ORG_ID" npx mastra env create staging --project "$PLATFORM_PROJECT_ID" --region us
MASTRA_ORG_ID="$PLATFORM_ORG_ID" npx mastra env db create staging --project "$PLATFORM_PROJECT_ID" --kind turso
```

Wait for the attachment to reach `ready`. Store the five required secrets in the environment editor as write-only secrets. Set `DATABASE_PROVIDER=turso` and the correct `POSTHOG_HOST` as environment config. Use the Platform editor when `mastra env vars set` reports that the environment reads legacy project settings. Use a clean copy of the template to deploy with the saved values. The CLI reports `No local env file — using env vars stored on the environment` when it uses this path.

```sh
npx mastra deploy --org "$PLATFORM_ORG_ID" --project "$PLATFORM_PROJECT_ID" --env staging
```

For a working checkout with a local `.env`, pass `--env-file .env.platform` and provide a Git-ignored file containing only the config intended for staging. Keep provider credentials in the environment's secret editor and leave the managed database variables to Platform. Keep the local `DATABASE_PROVIDER=local` and `MASTRA_STORAGE_URL` settings on your machine. Local file values can override saved settings during deployment. Choose `eu` when creating an environment in the EU. [CLI deployment reference](https://mastra.ai/reference/cli/mastra#mastra-deploy).

Wait for deployment to report a running service. Confirm the active deploy and database attachment before testing.

```sh
MASTRA_ORG_ID="$PLATFORM_ORG_ID" npx mastra env list --project "$PLATFORM_PROJECT_ID" --json
MASTRA_ORG_ID="$PLATFORM_ORG_ID" npx mastra env deploys staging --project "$PLATFORM_PROJECT_ID" --json
MASTRA_ORG_ID="$PLATFORM_ORG_ID" npx mastra env db list staging --project "$PLATFORM_PROJECT_ID" --json
```

Record the active deploy ID, the exact source revision you submitted including any uncommitted changes, and the attached database's ID, provider, and readiness. Send an authenticated request to the environment's **Server URL**.

```sh
curl --fail-with-body "$SERVER_URL/demo/support" \
  -H "Authorization: Bearer $DEMO_ALICE_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"message":"The integration stopped syncing after a token rotation. Where should I start?"}'
```

Set `SERVER_URL` to that deployment's URL and provide the corresponding deployed token securely in your shell. The hosted `POST /demo/support` route executes an agent and returns `agentId` and `decisions`. Use loopback development for the Studio profile selector and workflow control routes. [HTTP response format](support-demo.md#call-the-http-endpoint).

To smoke-test a production build with local LibSQL, set `DATABASE_PROVIDER=local` in `.env`, run `npm run build`, then run `npm run start`.

## Verify persistence across an application restart

Automatic recovery of interrupted active support runs is disabled because the trusted subject and dispatch are held in the original process. Inspect an interrupted run before starting a replacement. A deliberately suspended run can still resume through the trusted checkpoint command after a restart.

Use a trusted runner in the deployed application runtime with the deployed revision, configuration, and attached database. The runner must be able to execute the existing checkpoint script and its source dependencies. Arrange access through your deployment's supported operational tooling. The template exposes no hosted workflow administration endpoint. If runtime access is unavailable, report hosted workflow restart validation as pending. The separate [kill switch walkthrough](rollout-and-rollback.md#stop-a-suspended-beta-workflow-at-a-checkpoint) demonstrates a blocked resume.

1. Keep Alice's beta flags and fresh permit enabled. In that trusted runtime, run `node scripts/checkpoint-demo.mjs start`. Require `nativeStatus: suspended` and `betaReady: true`. Save the `runId` and original assignment. Set `RUN_ID` to that ID in the runner shell and run `node scripts/checkpoint-demo.mjs inspect "$RUN_ID"` to capture the stored checkpoint.
2. Restart the actual application service from your authenticated operator shell.

   ```sh
   MASTRA_ORG_ID="$PLATFORM_ORG_ID" npx mastra env restart staging --project "$PLATFORM_PROJECT_ID"
   ```

3. Record the restart time in UTC. Wait for the environment to return to running/ready in Platform and verify its active deploy with the commands above. Confirm an authenticated `/demo/support` request succeeds on the same target. Record readiness time and account for this traffic in your metric query.
4. Re-enter the trusted runtime after restart and set `RUN_ID` to the saved ID. Run `node scripts/checkpoint-demo.mjs inspect "$RUN_ID"`. Require the same suspended run and assignment. With Alice's permit still enabled, run `node scripts/checkpoint-demo.mjs resume "$RUN_ID"`.
5. Inspect again. Require the unchanged assignment, native `success`, and persisted audit with `checkpoint: workflow-response` and `action: completed`. Keep these results with the target identity, source revision, deploy ID, run ID, and restart/readiness times, without credentials.

Running `start` and `inspect` from separate operator processes against the attached database verifies database durability across those processes. For deployed workflow recovery, capture the suspension and resume in the trusted deployed runtime on either side of the application restart.

On a managed service without a runtime shell, use a disposable deployment copy with a startup-only probe. Have it start the native workflow in a suspended state using the configured Mastra instance and a fixed, test-owned run ID. Save the probe's resume mode in the environment and restart the same deployment. Compare the checkpoint and completion audit in the attached database, then redeploy a clean copy of the template. The probe can run entirely inside the server process without an HTTP route.

## Query native release metrics

The metrics exporter uses Platform's injected runtime identity and access token. For an interactive query, sign in with `npx mastra auth login` as a member of the project's organization and pass the organization and project IDs. For unattended queries, supply an organization-scoped Platform access token as `MASTRA_PLATFORM_ACCESS_TOKEN` in the query process. [Metrics API authentication and regional scope](https://mastra.ai/docs/mastra-platform/api#metrics-api).

Record UTC start and end times around a known number of successful authenticated `/demo/support` requests. Use an isolated target with no other traffic for this service in the project's query window, or verify and apply the environment filter supported by your Platform metric records before attributing a project aggregate to one deployment. A project ID and time range alone do not distinguish two environments serving concurrently. Exclude checkpoint-runner traffic from the window or account for it separately.

Replace the example UTC bounds with your test window.

```sh
MASTRA_PROJECT_ID="$PLATFORM_PROJECT_ID" \
  npx mastra api --url https://observability.mastra.ai \
  --header "X-Mastra-Organization-Id: $PLATFORM_ORG_ID" \
  metric aggregate '{"name":["support_release_executions"],"aggregation":"sum","filters":{"serviceName":"agent-feature-flags","timestamp":{"start":"2026-12-05T12:00:00Z","end":"2026-12-05T12:10:00Z"},"labels":{"release_outcome":"success"}}}'
```

Use `https://observability.eu.mastra.ai` for EU telemetry. Wait for ingestion and repeat the same bounded query if needed. Require a positive numeric sum matching the accounted successful traffic. Record the query scope, expected count, and observed sum. [Metric query filters](https://mastra.ai/reference/observability/metrics/queries#filters).

| What to inspect                        | Metric                                                      | Group by                                                                  |
| -------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------- |
| Completed execution count and duration | `support_release_executions`, `support_release_duration_ms` | `release_agent`, `release_experimentalModel_value`, `release_outcome`     |
| Entry permit decisions                 | `support_release_critical_decisions`                        | `release_boundary`, `release_critical_outcome`, `release_critical_reason` |
| Entry and checkpoint permit duration   | `support_release_critical_duration_ms`                      | `release_boundary`, `release_critical_outcome`, `release_critical_reason` |
| Protected action outcomes              | `support_protected_actions`                                 | `release_workflow`, `release_checkpoint`, `release_action`                |

Suspended executions do not emit the completed execution count or duration. A kill switch stop at a protected checkpoint records `release_outcome=blocked`. In local development, Mastra storage and PostHog receive filtered traces. On Platform, the runtime skips the storage trace exporter by default. The attached database still persists workflow state, and the custom metrics go to Platform Observability. Filtered traces exclude support text, full assignments, bearer tokens, and profile and organization IDs.

PostHog records exposure with the user's distinct ID when the agent completes a model step using an experiment assignment from the live SDK snapshot. A suspended workflow stores the assignment but skips exposure. On resume, the workflow uses its saved assignment without reevaluating PostHog or recreating an exposure event.
