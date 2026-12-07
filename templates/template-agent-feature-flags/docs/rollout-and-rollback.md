# Roll out and roll back agent changes

Set up the demo flags, then use fresh Studio runs or authenticated requests to test each rule change. [PostHog setup](posthog-setup.md), [demo requests](support-demo.md).

## Adjust the rollout percentage

1. Change Alice's `beta-support-agent` condition from 100% to 50%. Keep the other flags fixed and ensure no other rule enables that flag for Alice.
2. Send several requests as Alice. Under fixed rules, the same user keeps the same assignment.
3. Lower Alice's condition to 0% and confirm a new run selects `support-agent`. The model, tool, and workflow choices still follow their own flags. Restore 100% to select `support-agent-v2` again.
4. For a full rollback, disable `advanced-document-analysis`, `beta-support-agent`, `experimental-model`, and `workflow-v2`. New runs use the stable agent, model, and workflow with the document tool disabled.

Mastra resolves rollout flags once per run. Missing or invalid values use the defaults in the flag catalog. Suspended workflows reuse their saved assignment.

## Stop beta behavior on new runs

The `beta-runtime-enabled` kill switch requires a fresh remote `true` whenever a run requests beta behavior, including document analysis. The beta workflow response and document tool check the same flag again at their checkpoints.

Keep the flag active and lower Alice's matching condition to 0%. Ensure no other condition grants her access. Send a new request as Alice and check that it falls back to the stable agent, model, and workflow with document analysis disabled. Look for `release_boundary=entry` and `release_critical_reason=kill-switch-active` in the trace. Those values identify a confirmed remote `false`.

An uncertain permit also falls back to stable at entry. For example, deleting the flag can yield `missing`, and a PostHog authentication failure yields `provider-error`.

## Stop a suspended beta workflow at a checkpoint

Run the checkpoint command from a trusted process with access to the app's environment and database. The command starts runs as Alice and can only inspect or resume its own runs.

To share a local database with Studio, set `MASTRA_STORAGE_URL` in `.env` to an absolute `file:` URL, such as `file:/absolute/path/to/agent-feature-flags/.mastra/mastra.db`, and restart the dev server. By default, Studio uses `.mastra/mastra.db` and the checkpoint command uses `mastra.db` in the project root. Existing runs stay in the database where they were created.

1. Restore Alice's example flags and permit. Run `node scripts/checkpoint-demo.mjs start` from the project directory.
2. Save the `runId` and check for `nativeStatus: suspended` and `betaReady: true`. Exit code 2 means Alice lacked a complete beta assignment. Correct the flags and start a new run.
3. Run `node scripts/checkpoint-demo.mjs inspect <runId>` to read the saved assignment.
4. Apply the [0% permit rule](#stop-beta-behavior-on-new-runs) and run `node scripts/checkpoint-demo.mjs resume <runId>` once PostHog returns `false` for Alice.
5. Check that the assignment is unchanged, the audit records `workflow-response` as `blocked`, and `stop.code` is `kill-switch-active`. Inspect the run again to read the persisted audit. The native status can be `success` because the workflow handles the stop as a result.

An uncertain permit at a checkpoint returns `kill-switch-unavailable`. The check runs before the protected action. Compare model request counts in transport or provider logs during the resume interval to verify that a blocked response made no model call.

## Measure kill switch propagation

The remote request deadline defaults to 1,000 ms (`CRITICAL_REQUEST_TIMEOUT_MS`). The maximum permit age defaults to 1,500 ms (`CRITICAL_MAX_AGE_MS`), measured from the start of the remote request. Both settings apply to every critical flag and accept positive millisecond values up to 60,000. Existing deployments can keep using `BETA_CRITICAL_REQUEST_TIMEOUT_MS` and `BETA_CRITICAL_MAX_AGE_MS` until the new names are set.

1. Restore Alice's flags and confirm a beta run. Record the permit settings for the instances you can observe.
2. Send authenticated requests as Alice at a fixed cadence. Record UTC request times, latency, HTTP status, effective route, known instance IDs, and the entry permit trace.
3. Apply the same [0% permit rule](#stop-beta-behavior-on-new-runs). Record when you save the change and identify the last permitted entry and first confirmed `kill-switch-active` denial.
4. Report the elapsed time from saving the change to that first denial, together with the cadence and instance coverage. Track provider errors and timeouts separately. `support_release_critical_duration_ms` measures the evaluation request itself.

## Protect an operation with an independent critical flag

Both `booleanFlag` and `criticalFlag` use a **boolean release toggle** in PostHog. An ordinary boolean reads the current execution's snapshot and falls back to its declared default. A critical flag makes a fresh remote request for its own key and the trusted user each time you check it. Only an explicit, timely `true` permits the operation.

1. Create a boolean flag such as `publish-enabled` in PostHog and set its targeting rules.
2. Add `publishEnabled: criticalFlag('publish-enabled')` to `featureFlags` in [the catalog](../src/configs/feature-flags.ts).
3. Check the flag before invoking the agent, inside the tool's `execute` before its side effect, or in the workflow step immediately before the protected work. For a suspended workflow, perform the check after resume.

```ts
import { featureFlags } from './src/configs/feature-flags.ts';
import { checkCriticalFlag } from './src/mastra/core/feature-flags/posthog.ts';

const decision = await checkCriticalFlag(featureFlags.publishEnabled, subject, { signal: abortSignal });
if (decision.outcome !== 'allowed') {
  throw new Error(`Publishing blocked: ${decision.reason}`);
}
await publish();
```

Supply the subject from the authenticated execution. A confirmed `false` returns `stopped`. A missing flag, timeout or invalid response returns `uncertain`. Both paths skip the protected operation. The call site decides how to report the stop or offer a fallback. Each check governs the next operation and leaves completed work intact.

## Reuse the flag routing

Declare a flag in the [catalog](../src/configs/feature-flags.ts) and create its key in PostHog. The independent [AlphaAgent route](../src/mastra/server/alpha-route.ts) uses one boolean flag:

```ts
const { isAlphaTester } = featureFlags;
const flags = await loadFlagContext(user, isAlphaTester);
if (!isAlphaTester.read(flags)) throw new HTTPException(403);
const agent = mastra.getAgentById(alphaAgent.id);
```

Register the agent in Mastra. Its own definition supplies the ID. To try it, enable `is-alpha-tester` for Bob, then send the [authenticated demo request](support-demo.md#call-the-http-endpoint) to `POST /demo/alpha` with Bob's token. Bob receives `agentId: "alpha-agent"`. A profile outside the rollout gets HTTP 403 before generation.

Studio lists AlphaAgent for inspection. Its chat sends a native agent stream request, which the demo server rejects with HTTP 403 even for an alpha tester. Use the authenticated HTTP route above to run AlphaAgent. The Agent Router chat in Studio runs the support example.

Pass the loaded context as `requestContext` when invoking an agent or starting a workflow. Each consumer reads the same evaluated value. Use a boolean to choose two alternatives and a variant to index a model map.

| Component    | Example expression                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| Agent        | `isAlphaTester.read(flags) ? alphaAgent : standardAgent`                                             |
| Workflow     | `workflowV2.read(flags) ? workflowV2Implementation : stableWorkflow`                                 |
| Tools        | `toolsByFlag(advancedDocumentAnalysis, { analyzeDocument })`                                         |
| Instructions | `instructionByFlag(isAlphaTester, { enabled: previewInstructions, disabled: standardInstructions })` |
| Model        | `modelByFlag(experimentalModel, models)`                                                             |

The [flag catalog](../src/configs/feature-flags.ts) marks the four support assignments with `supportRollout(...)`. The support workflow saves those decisions in its checkpoint. The [support settings](../src/configs/support-settings.ts) define agent IDs, prompts, models and the default step budget. Its protected actions use the additional live permit described above.
