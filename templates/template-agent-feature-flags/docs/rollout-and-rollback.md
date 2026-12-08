# Roll out and roll back agent changes

Use the demo flag rules and start a new run for each comparison. [PostHog setup](posthog-setup.md), [demo requests](support-demo.md).

## Adjust the rollout percentage

1. Lower Alice's `beta-support-agent` condition from 100% to 50%. Make sure no other condition enables the flag for Alice.
2. Send several requests as Alice. The same user should keep the same assignment while the rules stay fixed.
3. Lower the condition to 0% and check that a new request selects `support-agent`. The model, tool, and workflow still follow their own flags. Restore 100% to select `support-agent-v2` again.
4. To roll back every support change, disable `advanced-document-analysis`, `beta-support-agent`, `experimental-model`, and `workflow-v2`. New runs use the stable agent, model, and workflow with the document tool disabled.

Each new run resolves its rollout flags once. Suspended workflows keep their saved assignment.

## Stop beta behavior on new runs

The `beta-runtime-enabled` kill switch requires a fresh remote permit when a new run selects any beta behavior, including document analysis. The beta workflow response and the document tool check again before they run.

Keep the flag active, lower Alice's matching condition to 0%, and make sure no other condition grants access. Send a new request as Alice and confirm the stable fallback with the document tool disabled. Look for `release_boundary=entry` and `release_critical_reason=kill-switch-active` in the trace to confirm PostHog returned `false`. An unavailable or uncertain permit also falls back to stable at entry.

## Stop a suspended beta workflow at a checkpoint

Run the checkpoint command in a trusted process with access to the app's environment and database. It starts runs as Alice and handles only runs created by the command.

Studio and the checkpoint command use different local database files by default. To share a database, set `MASTRA_STORAGE_URL` in `.env` to an absolute `file:` URL and restart Studio. Existing runs stay in their original database.

1. Restore Alice's example flags and permit, then run `node scripts/checkpoint-demo.mjs start`. Save the run ID and check for `nativeStatus` set to `suspended` and `betaReady` set to `true`. Exit code 2 means Alice did not receive the complete beta assignment.
2. Run `node scripts/checkpoint-demo.mjs inspect "$RUN_ID"` with the saved ID to see the assignment.
3. Apply the [0% permit rule](#stop-beta-behavior-on-new-runs), then run `node scripts/checkpoint-demo.mjs resume "$RUN_ID"`.
4. Confirm the assignment is unchanged, the audit marks `workflow-response` as `blocked`, and `stop.code` is `kill-switch-active`. Inspect again to see the persisted audit. The native status can be `success` because the workflow returns the stop as a result.

An uncertain permit at a checkpoint returns `kill-switch-unavailable`. To verify that no model call occurred, check the provider or transport request count during resume.

## Measure kill switch propagation

The remote request deadline and maximum permit age are configured in [`.env.example`](../.env.example). Permit age is measured from the start of the remote request.

1. Restore Alice's beta assignment and permit. Send authenticated requests as Alice at a fixed cadence and record UTC request times, latency, effective route, instance coverage, and entry permit outcomes.
2. Apply the [0% permit rule](#stop-beta-behavior-on-new-runs) and record when you save it. Identify the last permitted request and the first confirmed `kill-switch-active` denial.
3. Report the time from the change to the first confirmed denial, alongside the probe cadence and instance coverage. Record provider failures and timeouts separately. The `support_release_critical_duration_ms` metric measures the permit check itself.

## Protect an operation with an independent critical flag

Create a boolean flag in PostHog and declare it in the [catalog](../src/configs/feature-flags.ts), for example `publishEnabled: criticalFlag('publish-enabled')`. Check it immediately before the protected action, including after a workflow resumes. Use the subject from the authenticated execution.

```ts
const decision = await checkCriticalFlag(featureFlags.publishEnabled, subject, { signal: abortSignal });
if (decision.outcome !== 'allowed') {
  throw new Error(`Publishing blocked: ${decision.reason}`);
}
await publish();
```

Each check requests a fresh permit for its own key. A confirmed `false` returns `stopped`. Missing, invalid, or late evidence returns `uncertain`. Both outcomes skip the action.

## Reuse the flag routing

Declare the key and default in the [catalog](../src/configs/feature-flags.ts) and create the flag in PostHog. Use an ordinary boolean to choose between two alternatives, or use a variant to select from a model map.

- [The AlphaAgent HTTP route](../src/mastra/server/alpha-route.ts) evaluates one flag with `loadEnabledFlagContext` before calling a registered agent. [Try it with Bob's token](support-demo.md#try-alphaagent).
- [The support agent](../src/mastra/agents/support-agent.ts) uses `instructionByFlag`, `toolsByFlag`, and `modelByFlag` to read the same snapshot. Keep passing that request context to the selected agent.
- [The support policy](../src/configs/support-routing.ts) uses `createAgentRouter` to select a registered agent and derive its generation settings. The workflow stores the support rollout decisions declared with `supportRollout(...)` in the catalog.

## Enable an agent chat in local Studio

Register your agent in Mastra and add its ID to `studioChats`. For a direct chat, pass a boolean flag to `gatedStudioChat`. The server evaluates that flag for the signed-in profile on each turn. For an agent that delegates to a routing tool, use `routedStudioChat` with its routing policy. That policy receives the selected Studio preset. [Chat configuration](../src/configs/studio-chats.ts).

For example, after declaring `shippingChatEnabled` in the flag catalog, add this entry for your registered `shippingAgent`.

```ts
[shippingAgent.id]: gatedStudioChat(featureFlags.shippingChatEnabled),
```

The server allows the native chat stream for each configured agent ID. The demo's support agents run through Agent Router so the shared rollout policy can choose the agent and check the beta permit.

## Enable a workflow in local Studio

Register the workflow in Mastra and use its registration key in `studioWorkflows`. If the Mastra `workflows` object has a `shippingWorkflow` key, add the following entry using the same input schema as the workflow. [Workflow configuration](../src/configs/studio-workflows.ts).

```ts
shippingWorkflow: { inputSchema: shippingInputSchema },
```

Add `initialStateSchema` if Studio should accept initial state. Use the optional `prepare` callback to set trusted context or check access before execution. The support workflow uses this callback to resolve the selected example profile.

Signed-in users can start a new run and stream its results in local Studio. Each run belongs to the signed-in user.
