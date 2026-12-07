# Configure PostHog for the demo

Create these flags in the PostHog project configured for the demo. Enable server-side evaluation and leave evaluation contexts empty. [Provider credentials](../README.md#prerequisites).

| Flag key                     | Type         | Alice (`alice`, `acme`) | Bob (`bob`, `globex`) | Charlie (`charlie`, `contoso`) |
| ---------------------------- | ------------ | ----------------------- | --------------------- | ------------------------------ |
| `is-alpha-tester`            | Boolean      | `false`                 | `true`                | `false`                        |
| `advanced-document-analysis` | Boolean      | `true`                  | `true`                | `false`                        |
| `beta-support-agent`         | Boolean      | `true`                  | `false`               | `false`                        |
| `experimental-model`         | Multivariate | `beta`                  | `stable`              | `stable`                       |
| `workflow-v2`                | Boolean      | `true`                  | `false`               | `false`                        |
| `beta-runtime-enabled`       | Boolean      | `true`                  | `true`                | `false`                        |

For each boolean flag, use a 100% release condition with the `distinct_id equals` filter for each user marked `true`. Leave the `beta-runtime-enabled` payload empty. These rules use person targeting and work without group analytics. [PostHog release conditions](https://posthog.com/docs/feature-flags/creating-feature-flags).

For `experimental-model`, create `stable` and `beta` variants. Set the default distribution to 100% `stable` and 0% `beta`. Put Alice's 100% condition first and override its variant to `beta`. Add a 100% **Everyone** condition that uses the default distribution.

The agent runs up to three steps by default. To change the limit, paste a JSON payload like this into the variant's payload field. Use an integer from 1 to 10 and allow at least two steps for a tool call followed by an answer.

```json
{ "maxSteps": 5 }
```

## Add the example profiles to PostHog

If the person selector cannot find the example IDs, run this once from the project directory with your PostHog credentials in `.env`. Select each ID after its profile appears.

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

| When                                               | Data                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The server evaluates flags                         | The request contains the profile's distinct ID, requested flag keys and organization group when supplied. Custom subjects may also supply the person's `plan` and the organization's `tier` for targeting. The demo presets supply IDs only. Support sends another evaluation at each required live permit check.                                       |
| The selected support model completes a step        | For an accepted experimental model assignment, the SDK can enqueue `$feature_flag_called` and, for a matching experiment configuration, `$experiment_exposure`. Events carry the distinct ID, flag key, variant and evaluation or experiment metadata. SDK deduplication applies. Reading an ordinary flag from the context uses the existing snapshot. |
| Mastra exports spans with a PostHog key configured | The exporter sends filtered AI trace, span and generation events under the service ID `agent-feature-flags`. Fields can include timing, trace IDs, release decisions, model and token counts. Message content, tool inputs and outputs, and bearer tokens are excluded.                                                                                 |
| You run the optional profile script above          | The script captures `support_demo_profile_ready` for each example ID and sets the person's display name using `$set.name`. Flag targeting attributes are supplied to evaluation separately from this profile update.                                                                                                                                    |

The installed Mastra CLI also has its own analytics project. Starting the CLI can send a session event with an installation ID, session ID, hostname, OS, architecture, Node and CLI versions, and package manager. Set `MASTRA_TELEMETRY_DISABLED=1` to disable CLI analytics. The template uses `POSTHOG_PROJECT_API_KEY` for the application data in the table.
