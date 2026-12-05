# Configure PostHog for the demo

Run `npm run setup` and fill in the credentials from the [README](../README.md#prerequisites). Create the following flags in your PostHog project with server-side evaluation enabled. Leave evaluation contexts empty for the demo.

| Flag key                     | Type         | Alice (`alice`, `acme`) | Bob (`bob`, `globex`) | Charlie (`charlie`, `contoso`) |
| ---------------------------- | ------------ | ----------------------- | --------------------- | ------------------------------ |
| `advanced-document-analysis` | Boolean      | `true`                  | `true`                | `false`                        |
| `beta-support-agent`         | Boolean      | `true`                  | `false`               | `false`                        |
| `experimental-model`         | Multivariate | `beta`                  | `stable`              | `stable`                       |
| `workflow-v2`                | Boolean      | `true`                  | `false`               | `false`                        |
| `beta-runtime-enabled`       | Boolean      | `true`                  | `true`                | `false`                        |

Use person-property release conditions with `distinct_id equals` and the literal user IDs from the table. Set each targeted condition to 100%.

- For `beta-support-agent` and `workflow-v2`, target Alice.
- For `advanced-document-analysis` and `beta-runtime-enabled`, target Alice and Bob. Use separate condition sets if needed. Keep the permit flag boolean and leave its payload empty. Every enabled beta feature, including Bob's document tool, needs the permit.
- For `experimental-model`, create variants named `stable` and `beta`. Set the general distribution to 100% `stable` and 0% `beta`. Put Alice's condition first at 100% with the `beta` variant override. Add an **Everyone** condition at 100% that uses the general distribution. The payload is optional. To override the default of three agent steps, use `{"maxSteps":3}` with an integer from 1 to 10 and no other fields.

The server sends the selected example profile's user ID and `organization` group ID to PostHog. The example rules target users and work without group analytics. [PostHog release conditions](https://posthog.com/docs/feature-flags/creating-feature-flags).

## Make the example profiles selectable in PostHog

If the person selector needs existing profiles, run this once from the project directory. It sends one identified event for each synthetic profile to the project configured in `.env`.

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

After the profiles appear, select the matching distinct ID when editing each release condition. Then [start Mastra Studio](../README.md#quickstart-).
