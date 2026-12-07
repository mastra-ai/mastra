# Try the support demo

Sign in to local Mastra Studio using the [README quickstart](../README.md). In **Agents**, open **Agent Router** and start a fresh chat for each request. Studio lists the two support agents for inspection. The signed-in user owns each workflow run, and the request context preset selects the example user PostHog evaluates.

## Run the workflow in Studio

1. Open **Workflows** and select `supportWorkflow` (`support-workflow`).
2. Under **Request context**, choose a preset and click **Save**. Leave the initial state empty.
3. Run with `{"message":"The nightly sync failed after a token rotation. What should I check?"}`.
4. Compare `agentId` and `decisions` with the table.

## Expected assignments

With the [example PostHog rules](posthog-setup.md) in place, successful flag evaluations give these assignments.

| Profile | Agent              | Model variant and model       | Document tool | Workflow                  |
| ------- | ------------------ | ----------------------------- | ------------- | ------------------------- |
| Alice   | `support-agent-v2` | `beta`, `openai/gpt-5-mini`   | Available     | `support-workflow-beta`   |
| Bob     | `support-agent`    | `stable`, `openai/gpt-5-nano` | Available     | `support-workflow-stable` |
| Charlie | `support-agent`    | `stable`, `openai/gpt-5-nano` | Disabled      | `support-workflow-stable` |

## Try the document tool

Run this prompt as Bob, then as Charlie in a fresh run.

```text
Use the document analysis tool if it is available. List the headings, unchecked items, and word count.

# Sync incident
The nightly sync failed after a token rotation.
- [ ] Verify the rotated token.
- [x] Confirm the service is reachable.
```

Bob's trace should show an `analyzeDocument` call with `Sync incident` as the heading and `Verify the rotated token.` as the only unchecked item. Charlie's trace should show no document tool call.

## Call the HTTP endpoint

Run from the project directory while the dev server is running. For a hosted run, set `SERVER_URL` and supply the deployed tokens through your shell environment. Set `DEMO_PROFILE=Alice` to check only Alice.

```sh
node --env-file-if-exists=.env --input-type=module <<'JS'
const serverUrl = process.env.SERVER_URL || 'http://localhost:4111';
const message = 'The integration stopped syncing after a token rotation. Where should I start?';

const profiles = process.env.DEMO_PROFILE ? [process.env.DEMO_PROFILE.toUpperCase()] : ['ALICE', 'BOB', 'CHARLIE'];

for (const profile of profiles) {
  const tokenName = `DEMO_${profile}_TOKEN`;
  const token = process.env[tokenName];
  if (!token) throw new Error(`Set ${tokenName} before sending a request.`);
  const response = await fetch(new URL('/demo/support', serverUrl), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message }),
  });
  const { agentId, decisions, stop } = await response.json();
  console.log({ profile, status: response.status, agentId, decisions, stop });
}
JS
```

A `200` response contains `answer`, `agentId`, and `decisions`. The endpoint runs the selected agent and reports which `workflowVariant` the Studio workflow would use. Invalid or missing credentials return `401`. A protected action blocked after admission returns `409` with a structured `stop`.

## Try the alpha route

Send the same request to `POST /demo/alpha`. With the demo rules, Bob gets `agentId` set to `alpha-agent`, while Alice and Charlie get `403` before generation. Use this HTTP route to run AlphaAgent. Studio lists the agent for inspection.
