# Try the support demo

In Studio, the signed-in user owns each run. The request context preset determines which example user PostHog evaluates. Use a fresh chat for each Agent Router request, which accepts one message at a time.

## Run the workflow in Studio

1. Open **Workflows** and select `supportWorkflow` (`support-workflow`). It picks the implementation from the flag assignment.
2. Open **Request context**, select a preset, and click **Save**. Leave initial state empty.
3. Run with `{"message":"The nightly sync failed after a token rotation. What should I check?"}`.
4. Compare `agentId` and `decisions` with the assignments below.

## Expected assignments

| Profile | Agent              | Model variant and model       | Document tool | Workflow implementation   |
| ------- | ------------------ | ----------------------------- | ------------- | ------------------------- |
| Alice   | `support-agent-v2` | `beta`, `openai/gpt-5-mini`   | Available     | `support-workflow-beta`   |
| Bob     | `support-agent`    | `stable`, `openai/gpt-5-nano` | Available     | `support-workflow-stable` |
| Charlie | `support-agent`    | `stable`, `openai/gpt-5-nano` | Disabled      | `support-workflow-stable` |

The table assumes the [example PostHog rules](posthog-setup.md) and successful flag evaluations. See the [kill switch walkthrough](rollout-and-rollback.md#stop-beta-behavior-on-new-runs) for fallback behavior.

## Try the document tool

Run this prompt as Bob, then start a fresh run as Charlie.

```text
Use the document analysis tool if it is available. List the headings, unchecked items, and word count.

# Sync incident
The nightly sync failed after a token rotation.
- [ ] Verify the rotated token.
- [x] Confirm the service is reachable.
```

Look for the `analyzeDocument` call (`document-analysis`) in Bob's trace. Its result should identify `Sync incident` as the heading and `Verify the rotated token.` as the only unchecked item. Charlie's trace should show no document tool call.

## Call the HTTP endpoint

From the project directory, run this with the dev server running. Each bearer token selects the corresponding profile.

```sh
node --env-file=.env --input-type=module <<'JS'
const message = 'The integration stopped syncing after a token rotation. Where should I start?';
const profiles = {
  Alice: 'DEMO_ALICE_TOKEN',
  Bob: 'DEMO_BOB_TOKEN',
  Charlie: 'DEMO_CHARLIE_TOKEN',
};

for (const [profile, tokenEnv] of Object.entries(profiles)) {
  const response = await fetch('http://localhost:4111/demo/support', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env[tokenEnv]}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message }),
  });
  const { agentId, decisions, stop } = await response.json();
  console.log({ profile, status: response.status, agentId, decisions, stop });
}
JS
```

A `200` response contains `answer`, `agentId`, and `decisions`. Missing or invalid credentials return `401`. A protected action blocked after admission returns `409` with a structured `stop`. The endpoint runs the selected agent. Its `workflowVariant` field shows which implementation the Studio workflow would pick for the same flag assignment.
