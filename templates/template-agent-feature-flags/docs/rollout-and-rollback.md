# Roll out and roll back agent changes

Start with the [PostHog flag rules](posthog-setup.md) and verify the [demo assignments](support-demo.md#expected-assignments). Use fresh Studio runs or [authenticated HTTP requests](support-demo.md#call-the-http-endpoint) when checking changes to targeting. To inspect the actual workflow implementation, start a workflow run in Studio.

## Adjust the rollout percentage

1. Change Alice's `beta-support-agent` condition from 100% to 50%. Keep the other flags fixed, including the `beta-runtime-enabled` permit. Make sure Alice has no other matching condition that could grant access to the beta agent.
2. Send several new requests with the same profile. Under fixed rules, each user keeps the same assignment. The three demo profiles let you observe consistent bucketing for individual users. Use a larger audience to measure the actual rollout distribution.
3. Set Alice's condition to 0% and start another run. Expect `support-agent` with Alice's model, document tool, and workflow decisions still set by their respective flags. Restore Alice's condition to 100% and check that a new run selects `support-agent-v2`.
4. For a full rollout rollback, disable `advanced-document-analysis`, `beta-support-agent`, `experimental-model`, and `workflow-v2`. New runs select the stable agent, model, and workflow with the document tool disabled. Restore the original rules before testing the kill switch.

Mastra resolves ordinary flags once per execution. A suspended workflow keeps its saved assignment when it resumes. Consuming an accepted `experimental-model` variant records an exposure event. Default assignments omit experiment exposure.

## Stop beta behavior on new runs

`beta-runtime-enabled` serves as a kill switch. Each new run that requests beta behavior requires a fresh remote `true` before using it. Document analysis and protected workflow responses also check the permit immediately before running their protected action.

Keep the flag active in PostHog and set Alice's matching release condition to 0%, with no other condition permitting her. Start a fresh Alice request. A confirmed remote `false` falls back to the stable agent, model, and workflow and disables the document tool. In the trace, look for `release_boundary=entry` and `release_critical_reason=kill-switch-active`.

Missing, stale, and failed permit evaluations also fall back to stable at entry. If PostHog omits the key when a flag is disabled or removed, the trace reports `missing`. An HTTP 401 from PostHog reports `provider-error`. Keep the flag active and return an explicit `false` to observe a confirmed switch denial.

## Stop a suspended beta workflow at a checkpoint

Use the checkpoint command from a trusted operator process with access to the project's environment and database. It creates runs as Alice in Acme and limits inspection and resumption to runs it owns. The HTTP demo exposes only support requests. Keep the checkpoint command in the trusted environment.

If you are comparing the workflow state with the local dev server, configure both to use the same database. Set `MASTRA_STORAGE_URL` in `.env` to an absolute file URL, such as `file:/absolute/path/to/agent-feature-flags/.mastra/mastra.db`, using your actual project path. Restart the dev server to pick up the change. By default, dev uses `.mastra/mastra.db` and the checkpoint command uses `mastra.db` at the project root. Changing drivers or file paths does not migrate saved runs.

1. Restore Alice's beta rules and confirm `beta-runtime-enabled` returns `true`. Run `node scripts/checkpoint-demo.mjs start` from the project directory.
2. Save the returned `runId`. Check `nativeStatus: suspended`, `betaReady: true`, `support-workflow-beta`, and `support-agent-v2`. If the command exits with code 2, verify the assignment and permit in PostHog, then start a new run.
3. In a fresh process, run `node scripts/checkpoint-demo.mjs inspect <runId>` to read the saved assignment.
4. Set Alice's permit to 0% while keeping the flag active. Once PostHog returns `false` for Alice, run `node scripts/checkpoint-demo.mjs resume <runId>` in a fresh process.
5. Verify that the beta assignment is unchanged, the audit shows `checkpoint: workflow-response`, `action: blocked`, and `reason: kill-switch-active`, and the result shows `stop.code: kill-switch-active`. Run `inspect` again to read the persisted audit. The native workflow can report `success` because the structured stop is a valid result.

An uncertain checkpoint permit produces a structured `kill-switch-unavailable` stop with the reason recorded in the audit. A protected action that has already started can finish. To measure whether a blocked attempt invoked model generation, compare counts from an independent model transport or provider log for the resume interval.

## Measure kill switch propagation

The default request deadline is `BETA_CRITICAL_REQUEST_TIMEOUT_MS=1000` and the default maximum permit age is `BETA_CRITICAL_MAX_AGE_MS=1500`. Both accept positive millisecond values up to 60000. Invalid values use the defaults. Age is measured from the start of the remote request. Provider propagation and probe cadence also affect the enforcement delay you observe.

1. Restore Alice's rules and confirm a permitted beta run. Record the effective deadline and maximum age for each instance you will probe.
2. Send Alice's authenticated request at a fixed cadence. Record UTC request start and end, latency, HTTP status, effective route, instance if known, and the matching native critical trace outcome. If requests exceed the target cadence, record the actual start-to-start intervals.
3. Record when you submit the 0% permit change to PostHog and when the dashboard confirms it. Find the last allowed entry and the first trace with `release_boundary=entry` and `release_critical_reason=kill-switch-active`.
4. Report the time from the recorded change to the first confirmed blocked observation and the instances covered. Track missing flag keys, timeouts, and other provider failures separately. Resume a saved beta run as described above to observe checkpoint enforcement.

`support_release_critical_duration_ms` measures an evaluation request. Use the elapsed time between the flag change and the first confirmed denial to report propagation in the observed environment.

## Reuse the flag routing

1. Define the keys, types, and stable defaults for your use case in the [flag catalog](../src/configs/feature-flags.ts). Use the same keys and variant names in PostHog.
2. Register your agents with Mastra. Configure the router's `evaluate` callback to resolve only the flags you need for a trusted user or organization. Configure `select` to return the registered `agentId` for the snapshot. [Support routing example](../src/configs/support-routing.ts).
3. Read the resolved flags from `RequestContext` when selecting the model, instructions, or tools for the chosen agent. For a resumable workflow, save the selected implementation and snapshot in workflow state. Recheck the live kill switch before actions that must be stoppable after a rollout assignment is saved. [Agent configuration](../src/mastra/agents/support-behavior.ts), [workflow implementation](../src/mastra/workflows/support-workflow.ts).
