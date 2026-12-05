# Progressive Support Releases

Send a support request or a short document and receive troubleshooting guidance from a progressively released support implementation. PostHog selects the support agent, model, document analysis capability, and workflow version for each example profile. A separate remote permit controls entry into beta behavior and checks protected actions in running workflows.

## Why we built this

A support release can change several behaviors at once. Independent flags let you try a new agent, a different model, or document analysis with a selected audience. Persisting the assignment keeps a suspended workflow consistent, while a fresh permit check lets an operator stop its next protected action.

## Prerequisites

- **[OpenAI API key](https://platform.openai.com/api-keys)** provides access to `openai/gpt-5-nano` and `openai/gpt-5-mini`. Set `OPENAI_API_KEY`.
- **[PostHog project settings](https://app.posthog.com/settings/project)** provide the project token for `POSTHOG_PROJECT_API_KEY`. Use the project token, and set `POSTHOG_HOST` to the matching ingestion host, such as `https://us.i.posthog.com` or `https://eu.i.posthog.com`. This project uses the [official Node SDK](https://posthog.com/docs/libraries/node) for remote evaluation and privacy-filtered traces.
- Configure the five PostHog flags using the matrix below before expecting beta behavior. Leave evaluation contexts empty and choose server-side or both runtimes. The template sends trusted user IDs and an `organization` group ID. The walkthrough targets users, so group analytics configuration is unnecessary.
- Setup generates `DEMO_ALICE_TOKEN`, `DEMO_BOB_TOKEN`, and `DEMO_CHARLIE_TOKEN` in `.env`. These authenticate local Studio and HTTP access. Studio's example profile selects a targeting subject independently of the token used to sign in.
- Local `npm run dev` defaults to `.mastra/mastra.db`, while the direct checkpoint command defaults to `mastra.db` in the template directory. Set the same absolute persistent `file:` URL in `MASTRA_STORAGE_URL` before launching both to share workflow runs. Hosted operation requires Turso (`TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`) or PostgreSQL/Neon (`DATABASE_URL`). Set `DATABASE_PROVIDER` to `turso`, `postgres`, or `neon` when selecting a driver explicitly. Keep unused managed inputs blank.
- The critical policy defaults to `BETA_CRITICAL_REQUEST_TIMEOUT_MS=1000` and `BETA_CRITICAL_MAX_AGE_MS=1500`. Positive millisecond values up to 60000 are accepted. Invalid values use the defaults. Maximum age is measured from the start of the individual remote request.

### Configure the example flags

Create these exact keys in [PostHog Feature Flags](https://app.posthog.com/feature_flags). The entries describe the intended remote values after configuration.

| Flag key                     | Type         | Alice (`alice`, `acme`) | Bob (`bob`, `globex`) | Charlie (`charlie`, `contoso`) |
| ---------------------------- | ------------ | ----------------------- | --------------------- | ------------------------------ |
| `advanced-document-analysis` | Boolean      | `true`                  | `true`                | `false`                        |
| `beta-support-agent`         | Boolean      | `true`                  | `false`               | `false`                        |
| `experimental-model`         | Multivariate | `beta`                  | `stable`              | `stable`                       |
| `workflow-v2`                | Boolean      | `true`                  | `false`               | `false`                        |
| `beta-runtime-enabled`       | Boolean      | `true`                  | `true`                | `false`                        |

Use person-property release conditions with `distinct_id equals` and the literal IDs shown above. Give Alice 100% for `beta-support-agent` and `workflow-v2`. Give Alice and Bob 100% for `advanced-document-analysis` and `beta-runtime-enabled`, with separate condition sets if needed. Keep other users outside those boolean release conditions. PostHog documents [person targeting and percentage release conditions](https://posthog.com/docs/feature-flags/creating-feature-flags).

For `experimental-model`, create variants named `stable` and `beta`. Set the general distribution to 100% `stable` and 0% `beta`. Put an Alice condition first, at 100%, with its variant override set to `beta`, then an Everyone condition at 100% using the general distribution. Payloads are optional. An optional payload has the shape `{"maxSteps":3}`, with exactly one field and an integer between 1 and 10. The default is three steps.

If the person selector needs existing profiles, capture one identified event per ID in your own PostHog project. After setup, this one-time command loads `.env` and creates only the three synthetic profiles.

```sh
node --env-file=.env --input-type=module <<'JS'
import { PostHog } from 'posthog-node';
const client = new PostHog(process.env.POSTHOG_PROJECT_API_KEY, { host: process.env.POSTHOG_HOST });
try {
  for (const distinctId of ['alice', 'bob', 'charlie']) {
    client.capture({ distinctId, event: 'support_demo_profile_ready', properties: { $set: { name: distinctId } } });
  }
} finally {
  await client.shutdown();
}
JS
```

Select each literal ID after the profiles appear. Keep `beta-runtime-enabled` as an ordinary boolean permit with no variants or payload. Every enabled capability, including Bob's document tool, requires this separate permit.

## Quickstart 🚀

1. **Open the current checkout**
   - From the repository root, run `cd templates/template-agent-feature-flags`.
   - This template is not yet listed in the public `create-mastra` catalog. Use this checkout while its public scaffold entry is pending.
2. **Prepare the project**
   - Run `npm run setup`. It installs dependencies, copies `.env.example` to `.env` when needed, and generates missing demo tokens. Repeating it preserves configured values.
   - Fill in `.env` using Prerequisites.
   - Apply the example flag matrix in PostHog.
3. **Start Studio and authenticate**
   - Run `npm run dev` and open [Mastra Studio](http://localhost:4111).
   - On **Sign in to continue**, click **Sign in**. Enter `operator@example.test` for **Email** and the value of `DEMO_ALICE_TOKEN` from `.env` for **Password**. Click **Sign in** again.
   - Keep the default loopback bind address. The profile selector and native workflow execution are available in local development.
4. **Send the first support request**
   - Open **Agents**, choose **Agent Router** (`agent-router`), and start a fresh chat. Open **Request context**, choose **Alice** in **Request Context preset**, and click **Save**. The saved JSON is `{"exampleProfile":"alice"}`.
   - Send `Help me troubleshoot a failed sync. The sync started failing after I rotated the integration token.`
   - With the configured matrix and a fresh permit, expect troubleshooting guidance tagged with agent `support-agent-v2` and variant `beta`. The selected model is `openai/gpt-5-mini`.
   - If the native agent path reports `Agent routing failed. Try again or use the example workflow.`, record that failure and use **Workflows** → `supportWorkflow` (`support-workflow`). Select the same request-context preset, leave initial state empty, and execute `{"message":"Help me troubleshoot a failed sync. The sync started failing after I rotated the integration token."}`. Inspect the returned `agentId` and `decisions` against the table below.

## Try it out

- In fresh Agent Router chats and fresh `supportWorkflow` runs, select **Alice**, **Bob**, and **Charlie**. Compare the route and model against the expected results below. The workflow returns structured decisions for every profile. The registered stable and beta implementation workflows require server-owned dispatch, so start through `supportWorkflow`.
- Ask Alice and Bob to analyze the synthetic document below. Their `analyzeDocument` tool (`document-analysis`) extracts `Sync incident` as a heading and `Verify the rotated token.` as the unchecked action item. Inspect the actual tool call and its result. Charlie's execution has no document tool. Model wording can vary.
- Repeat the same three requests through the authenticated HTTP example. Each bearer token selects its own trusted profile. Putting a profile or flag value in the body cannot choose another subject.
- Change a rollout rule and start a new run. An existing suspended workflow retains its assignment. Use the checkpoint walkthrough to recheck the critical permit before its next protected action.
- Inspect native release traces and metrics to distinguish a confirmed permit denial from a provider failure. The propagation walkthrough records those outcomes separately.

Use this prompt for the document experiment.

```text
Analyze this supplied document using the document analysis tool when available.
Report its headings, unchecked action items, and word count, then suggest one next step.

# Sync incident
The nightly sync failed after a token rotation.
- [ ] Verify the rotated token.
- [x] Confirm the service is reachable.
```

| Example profile | Agent              | Model variant and model       | Document tool                        | Workflow implementation   |
| --------------- | ------------------ | ----------------------------- | ------------------------------------ | ------------------------- |
| Alice           | `support-agent-v2` | `beta`, `openai/gpt-5-mini`   | Available with a fresh action permit | `support-workflow-beta`   |
| Bob             | `support-agent`    | `stable`, `openai/gpt-5-nano` | Available with a fresh action permit | `support-workflow-stable` |
| Charlie         | `support-agent`    | `stable`, `openai/gpt-5-nano` | Unavailable                          | `support-workflow-stable` |

These results require the configured matrix and successful provider evaluations. Ordinary failures use stable defaults. A missing or uncertain critical permit suppresses enabled beta behavior for a new execution. Check observed decisions before describing a run as beta.

## Customization

- Open the project in your coding agent and ask, “Add a support profile for our staging organization and make document analysis available to that profile. Explore the code and propose a plan before making changes.” Start with `src/configs/profiles.ts` and `src/configs/feature-flags.ts`.
- Adapt the models, instructions, and allowed payload in `src/configs/support.ts` and the document analysis tool. Keep trusted identity selection and protected action checks when replacing the synthetic use case with a company integration.

## Authenticated HTTP

With the dev server running, execute this from the template directory. It loads credentials locally and sends the same document request with each profile's token. It prints route decisions and a structured stop when present. Add the answer to your own output only when needed.

```sh
node --env-file=.env --input-type=module <<'JS'
const message = `Analyze this supplied document using the document analysis tool when available.
Report its headings, unchecked action items, and word count, then suggest one next step.

# Sync incident
The nightly sync failed after a token rotation.
- [ ] Verify the rotated token.
- [x] Confirm the service is reachable.`;
for (const [profile, variable] of [
  ['Alice', 'DEMO_ALICE_TOKEN'],
  ['Bob', 'DEMO_BOB_TOKEN'],
  ['Charlie', 'DEMO_CHARLIE_TOKEN'],
]) {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const response = await fetch('http://localhost:4111/demo/support', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env[variable]}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message }),
  });
  const body = await response.json();
  console.log({ profile, startedAt, completedAt: new Date().toISOString(),
    latencyMs: Math.round(performance.now() - started), status: response.status,
    agentId: body.agentId, decisions: body.decisions, stop: body.stop });
}
JS
```

Successful requests return `answer`, `agentId`, and `decisions`. A protected stop returns HTTP 409 with `stop`. Missing or invalid bearer credentials return HTTP 401. Hosted demo tokens permit `POST /demo/support`. Local Studio adds a restricted set of native agent and workflow routes. HTTP resume and direct implementation execution are unavailable.

## Percentage rollout and ordinary rollback

Save the initial matrix before experimenting. For a simple percentage release, change the Alice condition for `beta-support-agent` from 100% to 50%, with no additional matching condition that would admit Alice. Keep `beta-runtime-enabled` permitted and the other flags fixed. Repeat fresh requests for each fixed subject. Under unchanged rules the same subject keeps its assignment. Three profiles are a small demonstration of bucketing and cannot establish a 50% population distribution.

Change Alice's condition to 0% and start another run, then restore 100% and start again. Record each rule save and observed route. This keeps document, model, and workflow changes independent. For a full ordinary rollback, disable all four ordinary flags (`advanced-document-analysis`, `beta-support-agent`, `experimental-model`, `workflow-v2`) and start new runs. Expect `support-agent`, the stable model, no document tool, and `support-workflow-stable`. Restore the matrix before the checkpoint experiment.

Ordinary flags are evaluated once per execution. An accepted `experimental-model` variant records exposure on consumption without another evaluation. A fallback does not record experiment exposure. Existing saved assignments retain their selected values after ordinary rollback.

## Stop a saved beta workflow at its checkpoint

The trusted operator command opens the existing configured Mastra instance and its native workflow store. Run it with access to the same template and database as the server. It always uses Alice in `acme`, generates its own prefixed run ID, and binds native ownership to `support-checkpoint-demo:alice`. Inspection and resume accept only this command's owned runs. The command prints a limited assignment, native status, audit, and stop. It omits the full snapshot and support response.

1. Restore Alice's all-beta matrix and a remote `true` for `beta-runtime-enabled`. Run `node scripts/checkpoint-demo.mjs start` from the template directory.
2. Save the returned `runId`. Confirm `nativeStatus` is `suspended`, `betaReady` is `true`, and the assignment includes `support-workflow-beta` and `support-agent-v2`. A stable fallback prints a precondition error and exits with code 2. Correct provider configuration and start a new run before proceeding.
3. In a separate process, run `node scripts/checkpoint-demo.mjs inspect <runId>`. Compare its assignment. This reads the native persisted record after the first process has exited.
4. Keep `beta-runtime-enabled` active in PostHog and change Alice's matched target condition to 0%, with no other condition that permits Alice. Verify that the provider returns an explicit boolean `false` for Alice. Then run `node scripts/checkpoint-demo.mjs resume <runId>` in a new process.
5. Expect the original beta assignment, audit `checkpoint=workflow-response`, `action=blocked`, `reason=kill-switch-active`, and stop `code=kill-switch-active`. Native workflow status can be `success` because the business stop is a valid structured result. Run `inspect` again to confirm the saved audit. A completed run cannot be resumed again through this command.

The checkpoint rechecks the permit before invoking support generation. A `true` permits that action to continue. A provider failure produces `kill-switch-unavailable`, with its reason recorded. Disabling or removing the flag can omit its key and give reason `missing`. HTTP 401 from PostHog gives `provider-error`. Those outcomes establish safe failure behavior. Record a successful explicit `false` observation to establish the kill switch demonstration.

The command reports the native audit. To establish zero protected operation invocations, use an independent observation source, such as a controlled model gateway request counter or a scoped provider audit record, and record before/after counts for the resume interval. The `blocked` audit and absence of an exported span alone cannot establish a zero invocation count. Document analysis also checks permission immediately before its synchronous operation and retains a stop for that execution.

Before starting the local server and checkpoint command, set `MASTRA_STORAGE_URL` in `.env` to the same absolute file URL, such as `file:/absolute/path/to/template-agent-feature-flags/.mastra/mastra.db`, using your template's actual path. Restart an already running server after setting it. The command resolves `.env` relative to its template directory, even when invoked elsewhere. Without this setting, `npm run dev` uses `.mastra/mastra.db` and the command uses template-root `mastra.db`. Switching storage drivers does not migrate existing runs.

## Measure critical control propagation

Each new execution with requested beta behavior obtains a separate remote permit. A protected workflow response and each document analysis operation check again at their boundary. There is no mid-inference cancellation loop. The configured request deadline and maximum age bound an individual check, while provider propagation and request scheduling affect observed enforcement.

1. Restore Alice's matrix and confirm beta behavior. Choose a probe interval, such as 1000 ms, and record the effective `BETA_CRITICAL_REQUEST_TIMEOUT_MS` and `BETA_CRITICAL_MAX_AGE_MS` for every instance.
2. Repeatedly send the authenticated Alice support request, recording UTC request start/end, end-to-end latency, route, decisions, HTTP status, and the matching native critical outcome/reason. Use a fixed cadence with no overlapping probe per instance. If requests take longer than the interval, record the actual start-to-start intervals.
3. Keep `beta-runtime-enabled` active and save the UTC time when PostHog accepts the change of Alice's matched target condition to 0%. Ensure no other condition permits Alice. Record the last allowed probe and the first blocked entry observation whose critical reason is `kill-switch-active`. New requests use stable defaults when admission is denied, so inspect the native critical observation alongside the route. A stable response alone can also result from ordinary fallback.
4. Report the interval from the provider change to the first confirmed blocked observation, the last allowed observation, probe cadence, request latencies, and instance coverage. Record routing or instance identity from trusted deployment logs. If requests cover only one instance or an unknown load-balanced subset, state that coverage explicitly.
5. Separately resume the saved beta checkpoint and collect its assignment, stop, audit, and independent operation counts. Record provider errors, missing keys, and timeouts in a separate failure series. They cannot establish propagation of a confirmed switch change.

Use an evidence table with UTC change time, probe start/end, instance, latency, effective route, critical boundary, critical outcome/reason, and provider failure status. Keep the measurement scoped to the observed environment and policy. Provider evaluation duration (`support_release_critical_duration_ms`) is one component of request latency. Neither duration alone measures provider change propagation.

## Hosted persistence and native metrics

Use your Mastra Platform project and environment to deploy this checkout. A template-specific deploy button is pending. These steps describe the acceptance procedure. A hosted restart and live metric query still require an actual configured deployment.

1. Attach a Turso, Neon, or Postgres database to the target environment before deployment. Set `DATABASE_PROVIDER` explicitly when both managed drivers have complete configuration. Hosted startup rejects local storage, missing managed configuration, and ambiguous automatic selection.
2. Configure `OPENAI_API_KEY`, `POSTHOG_PROJECT_API_KEY`, `POSTHOG_HOST`, the three unique demo token secrets, and the critical policy. Enable Platform observability. Platform supplies `MASTRA_PROJECT_ID` and `MASTRA_PLATFORM_ACCESS_TOKEN` for metric export, plus the managed database variables. See [system environment variables](https://mastra.ai/docs/mastra-platform/system-environment-variables).
3. Set the project directory to this template and use `npm run build` followed by `npm run start`. Send authenticated requests to `POST /demo/support` on the deployed URL. The local example-profile Studio routes stay restricted to local development.
4. Through a trusted operator process with the attached environment's managed database and equivalent configuration, run the checkpoint command's `start` and save its run ID and assignment. Restart the actual Platform deployment, then run `inspect` from a fresh trusted process against the same database. Compare the saved assignment before resuming. Also repeat the fixed percentage assignment and ordinary rollback experiment through the deployed endpoint. A restart of a local script alone cannot establish a hosted restart result.
5. In Platform observability, query the native custom metric `support_release_executions` over the request interval. Group by `release_agent` and `release_experimentalModel_value`, then inspect `support_release_duration_ms`. Query `support_release_critical_decisions` by `release_boundary`, `release_critical_outcome`, and `release_critical_reason`, and `support_protected_actions` by `release_workflow`, `release_checkpoint`, and `release_action`. Save the query interval and observed records with the restart evidence. See [Mastra custom metrics](https://mastra.ai/blog/introducing-custom-metrics).

Metrics use Mastra's native metrics API and `MastraPlatformExporter`. Local storage retains filtered traces. PostHog receives filtered native AI traces, while flag exposure remains a separate SDK event. Exports exclude support text, full snapshots, bearer tokens, and profile or organization IDs. Automatic usage supplies model tokens and cost when available. Telemetry delivery is best effort, so verify actual Platform records before claiming export success.

## About Mastra templates

This official Mastra template lives in the [Mastra monorepo](https://github.com/mastra-ai/mastra/tree/main/templates). It uses PostHog to release support behavior progressively and Mastra to route agents, persist workflow assignments, and record native telemetry.

[Want to contribute?](https://github.com/mastra-ai/mastra/blob/main/CONTRIBUTING.md)
