# Configure PostHog for the demo

Create the flags below in the demo's PostHog project. Set the evaluation runtime to **Server-side only** and leave evaluation contexts empty. [Provider credentials](../README.md#prerequisites).

| Flag key                     | Type         | Alice (`alice`) | Bob (`bob`) | Charlie (`charlie`) |
| ---------------------------- | ------------ | --------------- | ----------- | ------------------- |
| `is-alpha-tester`            | Boolean      | `false`         | `true`      | `false`             |
| `advanced-document-analysis` | Boolean      | `true`          | `true`      | `false`             |
| `beta-support-agent`         | Boolean      | `true`          | `false`     | `false`             |
| `experimental-model`         | Multivariate | `beta`          | `stable`    | `stable`            |
| `workflow-v2`                | Boolean      | `true`          | `false`     | `false`             |
| `beta-runtime-enabled`       | Boolean      | `true`          | `true`      | `false`             |

Remove any pre-populated release conditions from each flag before adding the rules below, including a 100% **Everyone** condition.

For each boolean flag, add a 100% release condition with the `distinct_id equals` filter for each user marked `true`. Leave the `beta-runtime-enabled` payload empty. These rules use person targeting. [PostHog release conditions](https://posthog.com/docs/feature-flags/creating-feature-flags).

For `experimental-model`, set the distribution to 100% `stable` and 0% `beta`. Put Alice's 100% condition first and override its variant to `beta`. Add a 100% **Everyone** condition that uses the default distribution.

The agent can take up to three steps by default. To change the limit, set a variant payload with only an integer `maxSteps` between 1 and 10. An invalid payload falls back to the stable variant and the default step limit. Allow at least two steps for a tool call followed by an answer.

```json
{ "maxSteps": 5 }
```

## Add the example profiles to PostHog

If the person selector cannot find the example IDs, run this once from the project directory to register them.

```sh
node --env-file=.env --input-type=module <<'JS'
import { PostHog } from 'posthog-node';

const client = new PostHog(process.env.POSTHOG_PROJECT_API_KEY, { host: process.env.POSTHOG_HOST });
try {
  for (const distinctId of ['alice', 'bob', 'charlie']) {
    client.capture({
      distinctId,
      event: 'support_demo_profile_ready',
      properties: { $set: { name: distinctId } },
    });
  }
} finally {
  await client.shutdown();
}
JS
```

## What reaches PostHog

- Flag evaluation sends the distinct ID, requested keys, and the organization group if supplied. Custom subjects can also send the person's `plan` and the organization's `tier`.
- When the selected support model completes a step using a live experiment assignment, the SDK can send `$feature_flag_called` and `$experiment_exposure`. SDK deduplication applies. Resumed workflows use the saved assignment without sending a new exposure.
- Filtered AI traces use the service ID `agent-feature-flags` and can include timing, release decisions, models, and token counts. The trace filter excludes messages, tool inputs and outputs, bearer tokens, and profile and organization IDs.

The Mastra CLI sends its own session analytics. Set `MASTRA_TELEMETRY_DISABLED=1` to disable them.
