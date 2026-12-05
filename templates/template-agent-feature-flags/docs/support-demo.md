# Try the support demo

Complete the [README quickstart](../README.md#quickstart-) and [configure the five PostHog flags](posthog-setup.md). In local Studio, the signed-in user owns the run and the selected request-context preset determines which example user PostHog evaluates. Start a fresh chat for each Agent Router request. The router accepts a single message per request.

## Run the workflow in Studio

1. Open **Workflows** and choose `supportWorkflow` (`support-workflow`).
2. In **Request context**, select an example preset and click **Save**. Leave initial state empty.
3. Start a fresh run with this input.

   ```json
   { "message": "The nightly sync started failing after I rotated the integration token. What should I check?" }
   ```

4. Inspect the returned `agentId` and `decisions`. For Alice, expect `support-agent-v2` with `modelVariant` and `workflowVariant` both set to `beta`.

Start both variants through `supportWorkflow`. It selects the implementation and supplies the server-owned context required to execute it. You can use this workflow if **Agent Router** reports `Agent routing failed. Try again or use the example workflow.`

## Expected assignments

| Profile | Agent              | Model variant and model       | Document tool                 | Workflow implementation   |
| ------- | ------------------ | ----------------------------- | ----------------------------- | ------------------------- |
| Alice   | `support-agent-v2` | `beta`, `openai/gpt-5-mini`   | Available with a fresh permit | `support-workflow-beta`   |
| Bob     | `support-agent`    | `stable`, `openai/gpt-5-nano` | Available with a fresh permit | `support-workflow-stable` |
| Charlie | `support-agent`    | `stable`, `openai/gpt-5-nano` | Disabled                      | `support-workflow-stable` |

These assignments assume the documented PostHog rules and successful evaluations. Missing or invalid rollout decisions use the safe defaults for their flags. If the critical permit is denied or uncertain at entry, the run uses stable settings with the document tool disabled.

## Try the document tool

Select Bob and send this prompt in a fresh Agent Router chat or workflow run. Repeat as Charlie.

```text
Analyze this supplied document using the document analysis tool when available.
Report its headings, unchecked action items, and word count, then suggest one next step.

# Sync incident
The nightly sync failed after a token rotation.
- [ ] Verify the rotated token.
- [x] Confirm the service is reachable.
```

Bob can call `analyzeDocument` (`document-analysis`). Inspect the run trace for the tool result. The heading should be `Sync incident` and the only unchecked item should be `Verify the rotated token.` Charlie's run has document analysis disabled. The response wording can vary.

## Call the HTTP endpoint

With the dev server running, execute this from the project directory. The script loads the generated tokens from `.env` and sends the same message for each profile.

```sh
node --env-file=.env --input-type=module <<'JS'
const message = 'The nightly sync started failing after I rotated the integration token. What should I check?';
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

The server derives identity from the bearer token. `POST /demo/support` returns `200` with `answer`, `agentId`, and `decisions`, `401` for missing or invalid credentials, or `409` with a structured `stop` if a protected action is blocked after admission. `workflowVariant` in this response is the configured workflow choice. To execute that workflow, start it through the Studio workflow entry point.
