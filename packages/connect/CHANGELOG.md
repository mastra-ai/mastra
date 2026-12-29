# @mastra/connect

## 1.8.0-alpha.3

### Minor Changes

- Added 20 incident.io tools that help agents investigate alerts and support people during an incident. ([#34683](https://github.com/mastra-ai/mastra/pull/34683))

  - **Alert notes:** list, get, create, update, and delete notes on an alert or alert group.
  - **Links:** list, add, and remove links on alerts and incidents, such as pull requests, tickets, and log searches.
  - **Incident context:** read related incidents, the activity log, call transcripts, and maintenance windows.
  - **Escalations:** see who was paged, who acknowledged, and who an escalation path would page now. These tools are read-only.

  ```ts
  import { tools } from '@mastra/connect';

  tools({
    providers: {
      'incident-io': {
        allowTools: ['incident_io_get_alert', 'incident_io_create_alert_note', 'incident_io_list_escalations'],
      },
    },
  });
  ```

### Patch Changes

- Updated dependencies [[`0c47e32`](https://github.com/mastra-ai/mastra/commit/0c47e321cb1d7fee3f24b49a723871aa84e2347b), [`1276ff4`](https://github.com/mastra-ai/mastra/commit/1276ff41cbb638f64e41f3f0d61cb69432b6e315), [`ecfae2f`](https://github.com/mastra-ai/mastra/commit/ecfae2f8923432db233a49aef52bbf48258434d7), [`66b41b9`](https://github.com/mastra-ai/mastra/commit/66b41b9cbb950fced5edad06e4c275f4c16f30e8), [`2654b66`](https://github.com/mastra-ai/mastra/commit/2654b66b40e38831cb254e726be9a6d6c744990e), [`4a83b15`](https://github.com/mastra-ai/mastra/commit/4a83b15bc7e8c6a2abb999e5fe9b54e417e07b8a), [`8342ee5`](https://github.com/mastra-ai/mastra/commit/8342ee57c9d21a95f35c5d1081bd151b2b70a24c), [`4580d02`](https://github.com/mastra-ai/mastra/commit/4580d022ea2e66b1070cf8f9141874a29452fc2c), [`4bbbe98`](https://github.com/mastra-ai/mastra/commit/4bbbe98d1906056f653b0b04a1fbaffaf2a1b0b8)]:
  - @mastra/core@1.92.0-alpha.20

## 1.7.2-alpha.2

### Patch Changes

- Fixed Twitter/X tool discovery for Platform connections keyed as `x`. Configure the toolset with `providers: ["x"]` and use `MASTRA_X_CONNECTION_ID` to pin a connection. Existing `twitter_v2_*` tool names are unchanged. The unreleased integration now matches only connections keyed `x`; `twitter-v2` is not a connection alias. ([#34372](https://github.com/mastra-ai/mastra/pull/34372))
- Updated dependencies [[`cb4b656`](https://github.com/mastra-ai/mastra/commit/cb4b656ca9a93379550a7e29349d3e0dc3775925), [`0a1b0fd`](https://github.com/mastra-ai/mastra/commit/0a1b0fda950962fe0df36359dc47a1902c076ec5), [`012caa7`](https://github.com/mastra-ai/mastra/commit/012caa75a5e4075e54ed052af80d72dcf034e580), [`33eba24`](https://github.com/mastra-ai/mastra/commit/33eba241db217baafa9ccfd37ed0f1714e02e9a7), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`19a3641`](https://github.com/mastra-ai/mastra/commit/19a364193dbede733d53f1056cad2f276037dc8e), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`ac0581f`](https://github.com/mastra-ai/mastra/commit/ac0581f098603e09fbfb38d4759f3aef641a3ba1), [`bd95721`](https://github.com/mastra-ai/mastra/commit/bd957215c230b165a12534c83d35d329288da840), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`1080c8a`](https://github.com/mastra-ai/mastra/commit/1080c8a4612a9df46a7858e1bd46af9058c4936b), [`2331d2c`](https://github.com/mastra-ai/mastra/commit/2331d2c600af799c36cd7bb7c11c8be7bdd375f7), [`cd390fa`](https://github.com/mastra-ai/mastra/commit/cd390fa602bcf511f626049fe29019120326ab1d), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`b284598`](https://github.com/mastra-ai/mastra/commit/b284598cd87286769302ecde2d35d343092e28af), [`2205595`](https://github.com/mastra-ai/mastra/commit/2205595923ebcaaf6e001a2cd1ca7015ba84abc4), [`ad33011`](https://github.com/mastra-ai/mastra/commit/ad33011e6d3aa7d665a4a00af5f91d1bd072299b), [`a1558f1`](https://github.com/mastra-ai/mastra/commit/a1558f1213dcf5b991256f797e68da01e2f78164), [`8748e5a`](https://github.com/mastra-ai/mastra/commit/8748e5a248095a405a497fd45bd6b8d013f1e236), [`3553c07`](https://github.com/mastra-ai/mastra/commit/3553c07ef9be946e58f6a73a7df5e322e63ccc41), [`b284598`](https://github.com/mastra-ai/mastra/commit/b284598cd87286769302ecde2d35d343092e28af), [`b284598`](https://github.com/mastra-ai/mastra/commit/b284598cd87286769302ecde2d35d343092e28af), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`e939509`](https://github.com/mastra-ai/mastra/commit/e939509a1a6171bcb7fc4412d29129c890e0d54c), [`6ec5828`](https://github.com/mastra-ai/mastra/commit/6ec5828a60c1318a88590d11d7763bc4b27d479d), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`f1ee5eb`](https://github.com/mastra-ai/mastra/commit/f1ee5eb525de9d538e5173492268ad99a336184c), [`a0c39d5`](https://github.com/mastra-ai/mastra/commit/a0c39d5a742ee90cb8994d80eada2eaa0e351471), [`9d98b33`](https://github.com/mastra-ai/mastra/commit/9d98b33afa77d32701e16b674c0941e321cda5a9), [`2cda1c2`](https://github.com/mastra-ai/mastra/commit/2cda1c28f269ab3442291acdca7d9fc35260202d), [`3e8efd4`](https://github.com/mastra-ai/mastra/commit/3e8efd444413f64f0c54be0e5c42b88ee8011fc1), [`8d1038a`](https://github.com/mastra-ai/mastra/commit/8d1038aab25f66449573d6b42d794be50c946d67), [`4f54fc2`](https://github.com/mastra-ai/mastra/commit/4f54fc21de25995dee5cf7b8989f8edde4099a97), [`b97a37e`](https://github.com/mastra-ai/mastra/commit/b97a37e2865d2344d22dc083a7c78ee1c5e64531), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0), [`0f48c77`](https://github.com/mastra-ai/mastra/commit/0f48c7758d3b5d6a8d3ddf7bfeab259b32f70a3b), [`a1f1410`](https://github.com/mastra-ai/mastra/commit/a1f1410133d957318fc9bbd046ca87d71d7ce1c0)]:
  - @mastra/core@1.92.0-alpha.14

## 1.7.2-alpha.1

### Patch Changes

- Fixed the SharePoint `list_list_content_types` and `list_site_pages` tools following a `cursor` to another host or endpoint. Cursors like `https://graph.microsoft.com.evil.com/...` or ones with `..` path segments are now rejected; next-page cursors returned by the tools keep working. ([#34114](https://github.com/mastra-ai/mastra/pull/34114))
- Updated dependencies [[`0f06e84`](https://github.com/mastra-ai/mastra/commit/0f06e842854f46569941537aa2f87e5c973f3eb0), [`823093f`](https://github.com/mastra-ai/mastra/commit/823093f2f4ad3d96b4582e0eb26281e281d580af), [`236d3f9`](https://github.com/mastra-ai/mastra/commit/236d3f9829301774615d73a201b8bf29400b020f), [`5a82aae`](https://github.com/mastra-ai/mastra/commit/5a82aae7807eb40f0181dfad8819dee354fef2d6), [`2b07e29`](https://github.com/mastra-ai/mastra/commit/2b07e290531a34d7877bd0c13ed88db1b1d94b86), [`9b4bb7d`](https://github.com/mastra-ai/mastra/commit/9b4bb7dc795cd4c59891448348b13bf51977c060), [`d98a50b`](https://github.com/mastra-ai/mastra/commit/d98a50b2dce824e493670a088481b4d5e53dae66), [`339a939`](https://github.com/mastra-ai/mastra/commit/339a939d3144f845884ffa20ef6626c5b7411b5a), [`8df87e8`](https://github.com/mastra-ai/mastra/commit/8df87e8441295f77c50628d4119a82e80aa88a45), [`f29fe03`](https://github.com/mastra-ai/mastra/commit/f29fe03f8157046c0c4c77b8cdf941c00c4e3d57), [`fdd1d2d`](https://github.com/mastra-ai/mastra/commit/fdd1d2d6716538dd7b185ab1eaae85d19f2b5254), [`c86aad2`](https://github.com/mastra-ai/mastra/commit/c86aad2c0be3d3d71802099f7f237f41c4fabf2e), [`2772dc2`](https://github.com/mastra-ai/mastra/commit/2772dc2de133adcde3febf3ebc4992a5f6f24c99), [`157425a`](https://github.com/mastra-ai/mastra/commit/157425a4cb4fd3247bcf4ae52441fd591b762879), [`d7ce95a`](https://github.com/mastra-ai/mastra/commit/d7ce95a763e560ad10639d827c43534f58d752d9), [`051bd55`](https://github.com/mastra-ai/mastra/commit/051bd5523c46330fa93a1319654f5b0d78c6321f), [`53d1439`](https://github.com/mastra-ai/mastra/commit/53d14394c85401f176af4ef2502bf5abf98a8f97), [`997586a`](https://github.com/mastra-ai/mastra/commit/997586a7126e7f3edcb86e2564a2bb10ebd23d55), [`ea93c63`](https://github.com/mastra-ai/mastra/commit/ea93c6399f56f17a0481447b40c2463cb6f55d44), [`da9c22b`](https://github.com/mastra-ai/mastra/commit/da9c22bd974d7ac1fd245645220f0497a97f9ab0), [`19bd709`](https://github.com/mastra-ai/mastra/commit/19bd709f9ec24f09c21ceeb0d2de01e196d62e69), [`520b73e`](https://github.com/mastra-ai/mastra/commit/520b73ee6b774d1ab53c35a06767e9d2285ce3a6), [`4f59d91`](https://github.com/mastra-ai/mastra/commit/4f59d9121de1b7ef1536eb1f5f85150c999739a9), [`c803749`](https://github.com/mastra-ai/mastra/commit/c803749d7577628dd1f48549bcd7eac2f8d7eb55), [`827c228`](https://github.com/mastra-ai/mastra/commit/827c2282eca1a3afd4a7850862ab7306ab094b33), [`f12dc21`](https://github.com/mastra-ai/mastra/commit/f12dc218b26384f46b640fcf8eb64f71848e26c3), [`c985913`](https://github.com/mastra-ai/mastra/commit/c98591370bce09f0821a00eb9b5974886e5b819e), [`e9aac71`](https://github.com/mastra-ai/mastra/commit/e9aac71b17a276b0ba3538737fe42530470eca75), [`ba3f866`](https://github.com/mastra-ai/mastra/commit/ba3f866abb53494830d089f90ffce09c1683e9b9), [`b861414`](https://github.com/mastra-ai/mastra/commit/b861414164c32cbd7bc1b06b833a4b9fbef568cc), [`7bd1fce`](https://github.com/mastra-ai/mastra/commit/7bd1fceff42ae97372a2c0bfed66cda638ac8d44), [`41cbad8`](https://github.com/mastra-ai/mastra/commit/41cbad871952c5723584a10c123e04413ea51117), [`f453c7e`](https://github.com/mastra-ai/mastra/commit/f453c7e02ca800ecd9b79efc369672f199afd987), [`e42c3a9`](https://github.com/mastra-ai/mastra/commit/e42c3a9fb180f72ccfd755bcf272ff1f238b5b7d), [`fbcc359`](https://github.com/mastra-ai/mastra/commit/fbcc359e993033a3f1580f8283feab642768ed9f), [`5298ca1`](https://github.com/mastra-ai/mastra/commit/5298ca15bef345fe401000f29d28bd916ba77aa6), [`aaf0582`](https://github.com/mastra-ai/mastra/commit/aaf0582482c3ae2e9f9d474082f348d4340f3fb7), [`f1a4cb1`](https://github.com/mastra-ai/mastra/commit/f1a4cb14edbd8336f458227e130496410308fdf4)]:
  - @mastra/core@1.92.0-alpha.10
  - @mastra/mcp@2.13.3-alpha.4

## 1.7.2-alpha.0

### Patch Changes

- Updated dependencies [[`c47905c`](https://github.com/mastra-ai/mastra/commit/c47905c0007e14307e316c16bf1df127b862f688), [`6f696ff`](https://github.com/mastra-ai/mastra/commit/6f696ff6211b67611066f6a6d4bf6514ccb43430), [`174f0b8`](https://github.com/mastra-ai/mastra/commit/174f0b83fd6fe02931ee2749ea656f73d8aa430d), [`5a07b01`](https://github.com/mastra-ai/mastra/commit/5a07b017c9bd1b33bd39671aceafc0f062e9523c), [`b3e96d3`](https://github.com/mastra-ai/mastra/commit/b3e96d3c718da282c91923592943b3946e7b1a15), [`e792451`](https://github.com/mastra-ai/mastra/commit/e7924517826b0a45a60505e86e7f4051e505728e), [`1cd63bc`](https://github.com/mastra-ai/mastra/commit/1cd63bccbbc5c51e55ac733629b3003ce9fbd4e4), [`1977d8b`](https://github.com/mastra-ai/mastra/commit/1977d8bf8c02dc21bcc8934f3d080c6ff2343e0f), [`9e7b5bd`](https://github.com/mastra-ai/mastra/commit/9e7b5bdb6844228889313871bbe9e5a59b145bc9), [`5a07b01`](https://github.com/mastra-ai/mastra/commit/5a07b017c9bd1b33bd39671aceafc0f062e9523c), [`4dd5b80`](https://github.com/mastra-ai/mastra/commit/4dd5b80059adee97912cb1bf8f85a0e9cdf7d537), [`6f696ff`](https://github.com/mastra-ai/mastra/commit/6f696ff6211b67611066f6a6d4bf6514ccb43430), [`1977d8b`](https://github.com/mastra-ai/mastra/commit/1977d8bf8c02dc21bcc8934f3d080c6ff2343e0f)]:
  - @mastra/core@1.92.0-alpha.1
  - @mastra/slack@1.14.0-alpha.0
  - @mastra/discord@1.4.0-alpha.0
  - @mastra/teams@0.2.0-alpha.0
  - @mastra/telegram@0.3.0-alpha.0
  - @mastra/mcp@2.13.3-alpha.0

## 1.7.1

### Patch Changes

- Updated dependencies [[`3f4944c`](https://github.com/mastra-ai/mastra/commit/3f4944c1d1bca7e0ab2d423a314cadc55727132e), [`f63bad7`](https://github.com/mastra-ai/mastra/commit/f63bad79a5772d96604619c6aa208d42b098f9da), [`b29f5e4`](https://github.com/mastra-ai/mastra/commit/b29f5e4236f5cb6d31bb0206513df42d6dba1507), [`01eddb4`](https://github.com/mastra-ai/mastra/commit/01eddb4fe5018acd059f685fe05e1c1f679b3569), [`da701af`](https://github.com/mastra-ai/mastra/commit/da701afe4150ecbbc440aea4f20712ab70a183d8), [`7bbf6be`](https://github.com/mastra-ai/mastra/commit/7bbf6befed8747e160814fed1706a318177c9955), [`f92de77`](https://github.com/mastra-ai/mastra/commit/f92de778d9ca44a50136af4242ec7ae671677a2f), [`9023e55`](https://github.com/mastra-ai/mastra/commit/9023e55e7426d959b0e77d26159e2a6b7bcf127e), [`cae062f`](https://github.com/mastra-ai/mastra/commit/cae062f5e49831b431e583d942eca50bab7d2292), [`785e369`](https://github.com/mastra-ai/mastra/commit/785e3696b48ebb3d42bb92aff20941ba4061ce94), [`77f2b31`](https://github.com/mastra-ai/mastra/commit/77f2b31f09d62ad6444a097681c9285dba8502fc), [`1b4025c`](https://github.com/mastra-ai/mastra/commit/1b4025c99b9c199eb36a437c0eec0f7296c29687), [`758cf61`](https://github.com/mastra-ai/mastra/commit/758cf61beb2bdaa7f4b67d7f0fe770562e15f3f0), [`7434df9`](https://github.com/mastra-ai/mastra/commit/7434df9bc09f84002c88f5ff05e23275d3c3815b)]:
  - @mastra/core@1.91.0
  - @mastra/mcp@2.13.2

## 1.7.1-alpha.0

### Patch Changes

- Updated dependencies [[`3f4944c`](https://github.com/mastra-ai/mastra/commit/3f4944c1d1bca7e0ab2d423a314cadc55727132e), [`f63bad7`](https://github.com/mastra-ai/mastra/commit/f63bad79a5772d96604619c6aa208d42b098f9da), [`b29f5e4`](https://github.com/mastra-ai/mastra/commit/b29f5e4236f5cb6d31bb0206513df42d6dba1507), [`01eddb4`](https://github.com/mastra-ai/mastra/commit/01eddb4fe5018acd059f685fe05e1c1f679b3569), [`da701af`](https://github.com/mastra-ai/mastra/commit/da701afe4150ecbbc440aea4f20712ab70a183d8), [`7bbf6be`](https://github.com/mastra-ai/mastra/commit/7bbf6befed8747e160814fed1706a318177c9955), [`6671dad`](https://github.com/mastra-ai/mastra/commit/6671dad3b3aafaf397278aafa19192c5f0907778), [`9023e55`](https://github.com/mastra-ai/mastra/commit/9023e55e7426d959b0e77d26159e2a6b7bcf127e), [`cae062f`](https://github.com/mastra-ai/mastra/commit/cae062f5e49831b431e583d942eca50bab7d2292), [`77f2b31`](https://github.com/mastra-ai/mastra/commit/77f2b31f09d62ad6444a097681c9285dba8502fc)]:
  - @mastra/core@1.91.0-alpha.0
  - @mastra/mcp@2.13.2-alpha.0

## 1.7.0

### Minor Changes

- `ConnectEventWorker` now keeps running when its subscription ends, and retries failing handlers. ([#31564](https://github.com/mastra-ai/mastra/pull/31564))

  When the subscription ends, for example because the events service refused the token, the worker logs it and subscribes again with backoff (starting at 1 second, doubling up to `maxReconnectDelayMs`, 30 seconds by default), resuming after the last event it handled. `after` and `afterTimestamp` only apply to the first subscription. If the service rejects the cursor, the worker starts at the newest event. `stop()` ends reconnection.

  A failing handler is retried before its event is logged and skipped: three attempts with backoff by default, set with `retry: { attempts, delayMs }`. A retry delay is capped at about 24.8 days, the longest Node's timers support.

  ```ts
  const connectEvents = new ConnectEventWorker(handlers, {
    retry: { attempts: 5, delayMs: 500 },
    maxReconnectDelayMs: 60_000,
  });
  ```

- Expose fixed payload field values from the Connect event catalog. Open-ended fields return `undefined`. ([#33169](https://github.com/mastra-ai/mastra/pull/33169))

  ```ts
  import { eventFieldOptions } from '@mastra/connect';

  const states = eventFieldOptions('github', 'pull_request.state'); // ['closed', 'open']
  ```

- Added `slackChannelTools()`, which gives an agent connected through the `slack-channels` channel the generated Slack tools without a separate platform `slack` tools connection. The tools call the Slack Web API directly as the agent's own minted Slack app, resolving the installation's bot token per call — from the current Slack conversation, or from the agent's active installation when running outside one (workflows, schedules, Studio). ([#33485](https://github.com/mastra-ai/mastra/pull/33485))

  ```typescript
  import { Agent } from '@mastra/core/agent';
  import { slackChannelTools } from '@mastra/connect';

  const assistant = new Agent({
    id: 'assistant',
    // ...
    tools: slackChannelTools(),
  });
  ```

  Four tools are excluded because their Slack API methods only accept user tokens, which channel apps don't hold: `slack_search_messages`, `slack_search_files`, `slack_create_reminder`, and `slack_set_status` (listed in the exported `SLACK_CHANNEL_TOOLS_EXCLUDED` constant). Requests are pinned to `https://slack.com/api/`. Inside a Slack conversation, calls are checked against the conversation's channel scope (the same `channels`/`channelIds`/`access`/`directMessages` options as `createSlackTools`), so by default the tools stay in the conversation's own channel and can never read other people's DMs with the bot.

### Patch Changes

- `slackChannelTools()` no longer includes `slack_invite_shared`, because the default Slack app manifest no longer requests the `conversations.connect:write` scope it needs. Configs that still name `slack_invite_shared` in `allowTools` or `disallowTools` keep working; the name is ignored. ([#33700](https://github.com/mastra-ai/mastra/pull/33700))

  To invite people through Slack Connect, use `tools()` with a platform `slack` connection instead:

  ```ts
  // Before
  tools: { ...slackChannelTools({ allowTools: ['slack_invite_shared'] }) }

  // After
  tools: tools({ providers: ['slack'], allowTools: ['slack_invite_shared'] })
  ```

- Fixed importing `@mastra/connect` in projects that use zod 3. It failed with `z.looseObject is not a function`, which also broke `@mastra/platform` and the Mastra CLI's `mastra gateway` commands in those projects. ([#33054](https://github.com/mastra-ai/mastra/pull/33054))

- Updated dependencies [[`8995f47`](https://github.com/mastra-ai/mastra/commit/8995f4738eb62f5162e4ae5d3fe60c1aa44a8667), [`3e8793c`](https://github.com/mastra-ai/mastra/commit/3e8793c95ea4c9a4938732bde9247ff98cf5fddd), [`7e2ff1e`](https://github.com/mastra-ai/mastra/commit/7e2ff1e17b83d7cd5370c82db711d6a82dc13fb3), [`7790e0d`](https://github.com/mastra-ai/mastra/commit/7790e0dc9d5d7cf5a01f7274a8bfb199e1242487), [`e42ab85`](https://github.com/mastra-ai/mastra/commit/e42ab856680c48065b0780ed3ea33b07e529aefc), [`7f57c26`](https://github.com/mastra-ai/mastra/commit/7f57c2671c02f5055f562cea8d332bd88d01ef3d), [`7e2ff1e`](https://github.com/mastra-ai/mastra/commit/7e2ff1e17b83d7cd5370c82db711d6a82dc13fb3), [`284926d`](https://github.com/mastra-ai/mastra/commit/284926d9dc600f0fffbf0f2f419fa9f6822c1911), [`cd2103f`](https://github.com/mastra-ai/mastra/commit/cd2103ffa901daaff27a278872a17e694f82ceae), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`73f7a65`](https://github.com/mastra-ai/mastra/commit/73f7a65043848a50298f55a0405648cc8985ac84), [`78e6ad5`](https://github.com/mastra-ai/mastra/commit/78e6ad57ad9baebb571a4c12467b4e19e79e0364), [`8e97bc9`](https://github.com/mastra-ai/mastra/commit/8e97bc9e21658c9cbb997aeb147585786156debb), [`2167f81`](https://github.com/mastra-ai/mastra/commit/2167f813bb648336efb57ebc4ddffa81df061631), [`8383fd6`](https://github.com/mastra-ai/mastra/commit/8383fd648df0dfa9c7eca139dd62e205d0264afd), [`3e275c2`](https://github.com/mastra-ai/mastra/commit/3e275c22ef94c6fc5e2ec13c6bc6310dea7c98c9), [`5a0a37e`](https://github.com/mastra-ai/mastra/commit/5a0a37e92473ebfe2b1b8cd3cf3947f17a21b4fd), [`5af1621`](https://github.com/mastra-ai/mastra/commit/5af1621eb0d99f8f026e6a0c197206feff9425c9), [`7da21fc`](https://github.com/mastra-ai/mastra/commit/7da21fc083f8be6472816e3caab3c73a9f192bd2), [`64845ee`](https://github.com/mastra-ai/mastra/commit/64845eec2c7030f555f538a255acdf33d1249351), [`460082d`](https://github.com/mastra-ai/mastra/commit/460082dfc918ab9c1070e92e51c8e7e6e5b42c92), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`68b1895`](https://github.com/mastra-ai/mastra/commit/68b1895dced54146194e29ff1ea7b88f916eebc0), [`da96085`](https://github.com/mastra-ai/mastra/commit/da9608579e537bf6f72d33d159d8ba03e0a50159), [`d6483bc`](https://github.com/mastra-ai/mastra/commit/d6483bc2c32112007fb3e6f5a84ac82fdee57220), [`f4d8afc`](https://github.com/mastra-ai/mastra/commit/f4d8afc5dd9693dd0bd220fc7b660693187fced3), [`f09c626`](https://github.com/mastra-ai/mastra/commit/f09c626c5bf7c3441c799ff80cb0822de2da70b4), [`ea1d441`](https://github.com/mastra-ai/mastra/commit/ea1d441622cdb25234e842c49c2a658c9f8a5d99), [`8f200bc`](https://github.com/mastra-ai/mastra/commit/8f200bc7fdd3eac3f3097f496654b52fac2c6536), [`cebd085`](https://github.com/mastra-ai/mastra/commit/cebd0853c05b7c2d450f72660336795d700d3682), [`bd4396f`](https://github.com/mastra-ai/mastra/commit/bd4396f60bf3d7f7cbef7756ad0df406f762cc8f), [`03ce4e0`](https://github.com/mastra-ai/mastra/commit/03ce4e0d9799dbac6780067312cefdb615556bea), [`17e4a4a`](https://github.com/mastra-ai/mastra/commit/17e4a4a5aaef5eb19d28e376693baf9cfd2d7f59), [`57dd621`](https://github.com/mastra-ai/mastra/commit/57dd621ec829848148b1d405535a115f757b4332), [`b2f4b89`](https://github.com/mastra-ai/mastra/commit/b2f4b89f356cc08b43293a7f3a7d81e75356b4b2), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96), [`3d60a7c`](https://github.com/mastra-ai/mastra/commit/3d60a7ceac928e9f871b52e7380cb38d6c887404), [`07f43bd`](https://github.com/mastra-ai/mastra/commit/07f43bd7e84e57101d84143b5cdbefef8a87dedf), [`c004905`](https://github.com/mastra-ai/mastra/commit/c0049055e2aaa4e14e49fe6acb620447894ebb6e), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`754a8b2`](https://github.com/mastra-ai/mastra/commit/754a8b209369805b488373fac5124fad7a4e1d2c), [`622792b`](https://github.com/mastra-ai/mastra/commit/622792bb815cd5a1cae17e5138f6713f3e61802d), [`e55902d`](https://github.com/mastra-ai/mastra/commit/e55902d4f350d289430176940ba767f488c796d7), [`aa5aa68`](https://github.com/mastra-ai/mastra/commit/aa5aa68c48f75f9dfef983bc0f731168511548be), [`bb7db14`](https://github.com/mastra-ai/mastra/commit/bb7db1443e884479d2a500770f33817216338715), [`867df8d`](https://github.com/mastra-ai/mastra/commit/867df8d5994db1d10e65acfcc848d5de0ac9f448), [`118f940`](https://github.com/mastra-ai/mastra/commit/118f940963a8d17439fe9cdd40b801f27f36eb1e), [`863d020`](https://github.com/mastra-ai/mastra/commit/863d020ab23456d692bb27f219b390a3df05105a), [`2b42f55`](https://github.com/mastra-ai/mastra/commit/2b42f5526da1c7baf8a3f788347d796cee58cc26), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96), [`03feec1`](https://github.com/mastra-ai/mastra/commit/03feec19ddfabcbcf44a5863b3b24440dfa9f3d4), [`0258a84`](https://github.com/mastra-ai/mastra/commit/0258a84c9caf11eb5ec484ab66eff546439b3799), [`a4f1cce`](https://github.com/mastra-ai/mastra/commit/a4f1cce6b28af7e524e5c5c7ea244e27ce26d875), [`a50a56d`](https://github.com/mastra-ai/mastra/commit/a50a56d44e8fff48b2f7feb5b1867956f7aee56e), [`1c071cc`](https://github.com/mastra-ai/mastra/commit/1c071ccc8febdcea6437670bb2c840b357ad14a4), [`3d60a7c`](https://github.com/mastra-ai/mastra/commit/3d60a7ceac928e9f871b52e7380cb38d6c887404), [`c384bb7`](https://github.com/mastra-ai/mastra/commit/c384bb7d605e8bad5511e9f7831cc0966c54a92b), [`9ab762d`](https://github.com/mastra-ai/mastra/commit/9ab762da1b497085b17f5b382bc77d114efaf4ac), [`e68f1e4`](https://github.com/mastra-ai/mastra/commit/e68f1e4fded15b0f66038a38e75f2ce81d31993b), [`08ec05d`](https://github.com/mastra-ai/mastra/commit/08ec05d69615a3bc504a67adcdef2c5a7ccc6b70), [`21bf680`](https://github.com/mastra-ai/mastra/commit/21bf68014b233372a04e8e809edd86762e0067ac), [`6badebe`](https://github.com/mastra-ai/mastra/commit/6badebe2089870d28421878680ef5dab34e47b14), [`0f39af2`](https://github.com/mastra-ai/mastra/commit/0f39af2e4640fb86a03e05b9eae733a85d79e127), [`d4fcb2a`](https://github.com/mastra-ai/mastra/commit/d4fcb2a05ed8ee1e186a1ba73c970d58f3a8fbeb), [`181631c`](https://github.com/mastra-ai/mastra/commit/181631cc843c9ce8d6a4d2166bd30fe9fb26f975), [`eb84c03`](https://github.com/mastra-ai/mastra/commit/eb84c033fe240967e4747baa0a3749476b8a154e), [`c5b8f4d`](https://github.com/mastra-ai/mastra/commit/c5b8f4d960ff8e9eb03cfbac57353b0fc75ba065), [`efa8fcb`](https://github.com/mastra-ai/mastra/commit/efa8fcbb359ef3bafafa56bbc26eb93a09eed2d7), [`0fe13cb`](https://github.com/mastra-ai/mastra/commit/0fe13cb47c615878923a0473bfdbb13a93912f43), [`05df5aa`](https://github.com/mastra-ai/mastra/commit/05df5aaa60a6e0cf342df4e33e93825dd9a8cc5f), [`ce056b1`](https://github.com/mastra-ai/mastra/commit/ce056b15dedff15be6e738b739b4f27634e0e02c), [`f211f27`](https://github.com/mastra-ai/mastra/commit/f211f27d4086ee1f13d3c48ab16534fbff33c872), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`4d7adbb`](https://github.com/mastra-ai/mastra/commit/4d7adbbddb62efd64ac6101a9006cd6b4b11b735), [`134c9e8`](https://github.com/mastra-ai/mastra/commit/134c9e89c81ead194be5ed0e81c4f8c488dc3ce5), [`efa8fcb`](https://github.com/mastra-ai/mastra/commit/efa8fcbb359ef3bafafa56bbc26eb93a09eed2d7), [`79b4bc3`](https://github.com/mastra-ai/mastra/commit/79b4bc3619950443573652ecff8fdbaf8bcd3544), [`9eae6ba`](https://github.com/mastra-ai/mastra/commit/9eae6ba4ab313969aa4e04cafb135e39364c1488), [`1a4b219`](https://github.com/mastra-ai/mastra/commit/1a4b21978086d7f23d445b0826cfe2e53e09ef3d), [`c004905`](https://github.com/mastra-ai/mastra/commit/c0049055e2aaa4e14e49fe6acb620447894ebb6e), [`a5dbc7d`](https://github.com/mastra-ai/mastra/commit/a5dbc7d1068583370aa36dfabdbddf7ef93426de), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`7c6a095`](https://github.com/mastra-ai/mastra/commit/7c6a095d3f5319525d23f3e68fb94b0970ba9354), [`601701e`](https://github.com/mastra-ai/mastra/commit/601701eacc0971fb51cd6ca5b3b1852c0e32d06e), [`dba543b`](https://github.com/mastra-ai/mastra/commit/dba543b20a9bf8cab4595d7b3a1edbc35d7cdb00), [`59a0546`](https://github.com/mastra-ai/mastra/commit/59a0546f9f0208780808f9af8382623fe4744fc5), [`daa53f8`](https://github.com/mastra-ai/mastra/commit/daa53f83f48a2e6a76961502422bc79c1be63bc5), [`0ab4f50`](https://github.com/mastra-ai/mastra/commit/0ab4f5096a8220158beaf2949786fbece2ea7616), [`8790526`](https://github.com/mastra-ai/mastra/commit/8790526bbe5abb86215f3b10a78072859919ea6b), [`be033b1`](https://github.com/mastra-ai/mastra/commit/be033b155fdd73daef0a7d7745a77443744af699), [`50da844`](https://github.com/mastra-ai/mastra/commit/50da84491b8be7d3d5cb7d0cae88f933155fdd91), [`9df643a`](https://github.com/mastra-ai/mastra/commit/9df643a476c08ce4e635a24570a0d9da164d8824), [`5527b00`](https://github.com/mastra-ai/mastra/commit/5527b005884b20768d8d3e0f9312100dd1cbe807), [`70dd38b`](https://github.com/mastra-ai/mastra/commit/70dd38bdb75a819155a1b4c49ba99612a1a56113), [`56a67b0`](https://github.com/mastra-ai/mastra/commit/56a67b0871e1d5d6af4eb122476343120d22bd48), [`14cb4dd`](https://github.com/mastra-ai/mastra/commit/14cb4dd0e446866501ba0956a4b6b294cf944801), [`24530f7`](https://github.com/mastra-ai/mastra/commit/24530f77f6bacc91ad64409ac4cdd166574c9354), [`8102b70`](https://github.com/mastra-ai/mastra/commit/8102b70ea624ec9bb4abd1263c3b599da6298662), [`558f920`](https://github.com/mastra-ai/mastra/commit/558f9202ec78fa472e40fe59ff18baaa5b3ad05d), [`30f7747`](https://github.com/mastra-ai/mastra/commit/30f774728632ff87f1f8dd68e1a3b5f6171afe1f), [`ca8ed55`](https://github.com/mastra-ai/mastra/commit/ca8ed55d505e93ca6196a149b6073c7836672d17), [`c300b24`](https://github.com/mastra-ai/mastra/commit/c300b249f71c169246f8aca4df09eb347df6a296), [`5eb5334`](https://github.com/mastra-ai/mastra/commit/5eb5334bfc17f95cb18e99221009595042182aab), [`29ccfe1`](https://github.com/mastra-ai/mastra/commit/29ccfe1355c297cf7c55ee262dfc9d485f70f912), [`73f7a65`](https://github.com/mastra-ai/mastra/commit/73f7a65043848a50298f55a0405648cc8985ac84), [`23d7c9b`](https://github.com/mastra-ai/mastra/commit/23d7c9bea3d38fb48aa1a2046fd241c8031ae94f), [`9c6d7f3`](https://github.com/mastra-ai/mastra/commit/9c6d7f33312ffe8b69a2bd42133a5b23bcb066fa), [`9fd6cb2`](https://github.com/mastra-ai/mastra/commit/9fd6cb280edbac7804e203b0bc41c11918e598cd), [`0c8d472`](https://github.com/mastra-ai/mastra/commit/0c8d4725cbf57ee239fa157e448170ad8b470d64), [`b1c9192`](https://github.com/mastra-ai/mastra/commit/b1c9192a46e60607dfdebe3673ef8683ece1a4e7), [`87047b4`](https://github.com/mastra-ai/mastra/commit/87047b4a648d24d7e874878393bf1b90404e1eda), [`5f72847`](https://github.com/mastra-ai/mastra/commit/5f72847d779f9cf1a0ea7d59c050e82be0d1c6fd), [`1975c0d`](https://github.com/mastra-ai/mastra/commit/1975c0d721512432a111f285ebbac853ba6faab6), [`b72f7f2`](https://github.com/mastra-ai/mastra/commit/b72f7f2921547ca9f1ba66cb02836c18d7db123e), [`ad04404`](https://github.com/mastra-ai/mastra/commit/ad04404ffd0ba9db63c76177d3ec53fc7d9ab422), [`c23eaca`](https://github.com/mastra-ai/mastra/commit/c23eacacf81370bab96cdc1942a04bdfb54919f2), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`9664d5a`](https://github.com/mastra-ai/mastra/commit/9664d5ae20a0866be381b2fa8577b108ecefc187), [`934f53a`](https://github.com/mastra-ai/mastra/commit/934f53a34b4b1a47ea501381b66862eb1e643b5a), [`6dac62a`](https://github.com/mastra-ai/mastra/commit/6dac62a9c74245674ae3f3e83e879ea802fb69ad), [`fe42ae2`](https://github.com/mastra-ai/mastra/commit/fe42ae285d037a9e41e5744a78fc823121ba1e7e), [`326e7f2`](https://github.com/mastra-ai/mastra/commit/326e7f2a251be730e1de67def2ee07519b8cd6c4), [`d2266ce`](https://github.com/mastra-ai/mastra/commit/d2266ce004101f748e439123a963d18eaa762000), [`adf34eb`](https://github.com/mastra-ai/mastra/commit/adf34eb2a1eb13eace24db7ebcd70e1dc820c978), [`1675a24`](https://github.com/mastra-ai/mastra/commit/1675a240d52f3e522d10fef40cb4d65f88fc6a30), [`d26d0ef`](https://github.com/mastra-ai/mastra/commit/d26d0efa440007b89516fe17d716cd2ddeb654b8), [`753fa72`](https://github.com/mastra-ai/mastra/commit/753fa728a7ae8fe2f066d87bd57eb37a6e942862), [`3e3ea86`](https://github.com/mastra-ai/mastra/commit/3e3ea86f2da9e962fcd3f667d74d74b6043514ad), [`84002dc`](https://github.com/mastra-ai/mastra/commit/84002dc33039206e128123570cfe4d059634af60), [`3401756`](https://github.com/mastra-ai/mastra/commit/34017564f9336c89c490d764220686a407c90c98), [`fd783fc`](https://github.com/mastra-ai/mastra/commit/fd783fc11c7efed8cf41432d6394bb65cb7bf443), [`7d7be12`](https://github.com/mastra-ai/mastra/commit/7d7be12c9566cecf6ff197137a145da7c25c7bc3), [`6a1c4ac`](https://github.com/mastra-ai/mastra/commit/6a1c4ac9fdd99f4c1254613ebf9a9bbd1822393a), [`c1e3d38`](https://github.com/mastra-ai/mastra/commit/c1e3d3865d59b8204998e94cc0e01c6280320c2c), [`c403457`](https://github.com/mastra-ai/mastra/commit/c403457f6bc2011145da4b6b5f7f3a58aea5094d), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96), [`24f761d`](https://github.com/mastra-ai/mastra/commit/24f761d318be3bf4667a5d28361aa3a38a60ae90), [`c7ed506`](https://github.com/mastra-ai/mastra/commit/c7ed50626e261d542fb0b75a3d4cce03c46f5fbf), [`258b605`](https://github.com/mastra-ai/mastra/commit/258b60500f72e7b2b85ccf075627ae61d04185ff), [`2bd4222`](https://github.com/mastra-ai/mastra/commit/2bd4222279081408137efb219c5495934ab1aad6), [`ac20ee0`](https://github.com/mastra-ai/mastra/commit/ac20ee0829ec76c193d2d1964a543f29f26ca5b4), [`26295ef`](https://github.com/mastra-ai/mastra/commit/26295ef1bcf50053c99e6d99bae27aadbc099d62), [`436ce1f`](https://github.com/mastra-ai/mastra/commit/436ce1fab4f03bdec6884ac8b46d3219ac84a1f0), [`720f226`](https://github.com/mastra-ai/mastra/commit/720f2266a6a15a18896bd17d44e4591cb4e334f8), [`ba78ea8`](https://github.com/mastra-ai/mastra/commit/ba78ea82c16cd055c29e11098db9edef2d0fe43b), [`802da3f`](https://github.com/mastra-ai/mastra/commit/802da3f09cb874bd80a139b92de2092977f6cf05), [`12a2c1a`](https://github.com/mastra-ai/mastra/commit/12a2c1ae2ff6d59b1fffae9127f98a5c9d497099), [`195eb99`](https://github.com/mastra-ai/mastra/commit/195eb99712c03b57a315024dc7fc9f3f993e7273), [`010b8c3`](https://github.com/mastra-ai/mastra/commit/010b8c33b30b1f47821a3d5a9255b0cf2a097110), [`95deece`](https://github.com/mastra-ai/mastra/commit/95deece3b282a96184786bf29f89129b0fc146a2), [`56b7cb1`](https://github.com/mastra-ai/mastra/commit/56b7cb1ae09a1288d8e992d02910511ce84dee69), [`c326605`](https://github.com/mastra-ai/mastra/commit/c326605e05b85b6a258b35fe70d34439b8fe885a), [`3c71fbe`](https://github.com/mastra-ai/mastra/commit/3c71fbeaab11f1575e6ff67f00ec4a7db31bcc2a), [`5414420`](https://github.com/mastra-ai/mastra/commit/5414420b0c735fd82f419feb084e5a5a07356612), [`8e5d9b8`](https://github.com/mastra-ai/mastra/commit/8e5d9b89d55b2b90d6e4d1a402b5c2ef0b64d34f), [`c840241`](https://github.com/mastra-ai/mastra/commit/c840241cfe79218a2b05e3c709e1694907b3124d)]:
  - @mastra/core@1.90.0
  - @mastra/slack@1.13.0
  - @mastra/mcp@2.13.1

## 1.7.0-alpha.5

### Patch Changes

- `slackChannelTools()` no longer includes `slack_invite_shared`, because the default Slack app manifest no longer requests the `conversations.connect:write` scope it needs. Configs that still name `slack_invite_shared` in `allowTools` or `disallowTools` keep working; the name is ignored. ([#33700](https://github.com/mastra-ai/mastra/pull/33700))

  To invite people through Slack Connect, use `tools()` with a platform `slack` connection instead:

  ```ts
  // Before
  tools: { ...slackChannelTools({ allowTools: ['slack_invite_shared'] }) }

  // After
  tools: tools({ providers: ['slack'], allowTools: ['slack_invite_shared'] })
  ```

- Updated dependencies [[`cd2103f`](https://github.com/mastra-ai/mastra/commit/cd2103ffa901daaff27a278872a17e694f82ceae), [`64845ee`](https://github.com/mastra-ai/mastra/commit/64845eec2c7030f555f538a255acdf33d1249351), [`622792b`](https://github.com/mastra-ai/mastra/commit/622792bb815cd5a1cae17e5138f6713f3e61802d), [`867df8d`](https://github.com/mastra-ai/mastra/commit/867df8d5994db1d10e65acfcc848d5de0ac9f448), [`0fe13cb`](https://github.com/mastra-ai/mastra/commit/0fe13cb47c615878923a0473bfdbb13a93912f43), [`ce056b1`](https://github.com/mastra-ai/mastra/commit/ce056b15dedff15be6e738b739b4f27634e0e02c), [`4d7adbb`](https://github.com/mastra-ai/mastra/commit/4d7adbbddb62efd64ac6101a9006cd6b4b11b735), [`dba543b`](https://github.com/mastra-ai/mastra/commit/dba543b20a9bf8cab4595d7b3a1edbc35d7cdb00), [`5f72847`](https://github.com/mastra-ai/mastra/commit/5f72847d779f9cf1a0ea7d59c050e82be0d1c6fd), [`1975c0d`](https://github.com/mastra-ai/mastra/commit/1975c0d721512432a111f285ebbac853ba6faab6), [`d2266ce`](https://github.com/mastra-ai/mastra/commit/d2266ce004101f748e439123a963d18eaa762000), [`258b605`](https://github.com/mastra-ai/mastra/commit/258b60500f72e7b2b85ccf075627ae61d04185ff), [`010b8c3`](https://github.com/mastra-ai/mastra/commit/010b8c33b30b1f47821a3d5a9255b0cf2a097110)]:
  - @mastra/core@1.90.0-alpha.14
  - @mastra/slack@1.13.0-alpha.4

## 1.7.0-alpha.4

### Minor Changes

- Added `slackChannelTools()`, which gives an agent connected through the `slack-channels` channel the generated Slack tools without a separate platform `slack` tools connection. The tools call the Slack Web API directly as the agent's own minted Slack app, resolving the installation's bot token per call — from the current Slack conversation, or from the agent's active installation when running outside one (workflows, schedules, Studio). ([#33485](https://github.com/mastra-ai/mastra/pull/33485))

  ```typescript
  import { Agent } from '@mastra/core/agent';
  import { slackChannelTools } from '@mastra/connect';

  const assistant = new Agent({
    id: 'assistant',
    // ...
    tools: slackChannelTools(),
  });
  ```

  Four tools are excluded because their Slack API methods only accept user tokens, which channel apps don't hold: `slack_search_messages`, `slack_search_files`, `slack_create_reminder`, and `slack_set_status` (listed in the exported `SLACK_CHANNEL_TOOLS_EXCLUDED` constant). Requests are pinned to `https://slack.com/api/`. Inside a Slack conversation, calls are checked against the conversation's channel scope (the same `channels`/`channelIds`/`access`/`directMessages` options as `createSlackTools`), so by default the tools stay in the conversation's own channel and can never read other people's DMs with the bot.

### Patch Changes

- Updated dependencies [[`3e275c2`](https://github.com/mastra-ai/mastra/commit/3e275c22ef94c6fc5e2ec13c6bc6310dea7c98c9), [`5af1621`](https://github.com/mastra-ai/mastra/commit/5af1621eb0d99f8f026e6a0c197206feff9425c9), [`f09c626`](https://github.com/mastra-ai/mastra/commit/f09c626c5bf7c3441c799ff80cb0822de2da70b4), [`0f39af2`](https://github.com/mastra-ai/mastra/commit/0f39af2e4640fb86a03e05b9eae733a85d79e127), [`56a67b0`](https://github.com/mastra-ai/mastra/commit/56a67b0871e1d5d6af4eb122476343120d22bd48), [`8102b70`](https://github.com/mastra-ai/mastra/commit/8102b70ea624ec9bb4abd1263c3b599da6298662), [`30f7747`](https://github.com/mastra-ai/mastra/commit/30f774728632ff87f1f8dd68e1a3b5f6171afe1f), [`0c8d472`](https://github.com/mastra-ai/mastra/commit/0c8d4725cbf57ee239fa157e448170ad8b470d64), [`fd783fc`](https://github.com/mastra-ai/mastra/commit/fd783fc11c7efed8cf41432d6394bb65cb7bf443), [`802da3f`](https://github.com/mastra-ai/mastra/commit/802da3f09cb874bd80a139b92de2092977f6cf05), [`12a2c1a`](https://github.com/mastra-ai/mastra/commit/12a2c1ae2ff6d59b1fffae9127f98a5c9d497099), [`95deece`](https://github.com/mastra-ai/mastra/commit/95deece3b282a96184786bf29f89129b0fc146a2), [`c326605`](https://github.com/mastra-ai/mastra/commit/c326605e05b85b6a258b35fe70d34439b8fe885a)]:
  - @mastra/core@1.90.0-alpha.12
  - @mastra/slack@1.13.0-alpha.3

## 1.7.0-alpha.3

### Patch Changes

- Updated dependencies [[`7f57c26`](https://github.com/mastra-ai/mastra/commit/7f57c2671c02f5055f562cea8d332bd88d01ef3d), [`2167f81`](https://github.com/mastra-ai/mastra/commit/2167f813bb648336efb57ebc4ddffa81df061631), [`7da21fc`](https://github.com/mastra-ai/mastra/commit/7da21fc083f8be6472816e3caab3c73a9f192bd2), [`d6483bc`](https://github.com/mastra-ai/mastra/commit/d6483bc2c32112007fb3e6f5a84ac82fdee57220), [`b2f4b89`](https://github.com/mastra-ai/mastra/commit/b2f4b89f356cc08b43293a7f3a7d81e75356b4b2), [`08ec05d`](https://github.com/mastra-ai/mastra/commit/08ec05d69615a3bc504a67adcdef2c5a7ccc6b70), [`d4fcb2a`](https://github.com/mastra-ai/mastra/commit/d4fcb2a05ed8ee1e186a1ba73c970d58f3a8fbeb), [`eb84c03`](https://github.com/mastra-ai/mastra/commit/eb84c033fe240967e4747baa0a3749476b8a154e), [`5eb5334`](https://github.com/mastra-ai/mastra/commit/5eb5334bfc17f95cb18e99221009595042182aab), [`23d7c9b`](https://github.com/mastra-ai/mastra/commit/23d7c9bea3d38fb48aa1a2046fd241c8031ae94f), [`b1c9192`](https://github.com/mastra-ai/mastra/commit/b1c9192a46e60607dfdebe3673ef8683ece1a4e7), [`6dac62a`](https://github.com/mastra-ai/mastra/commit/6dac62a9c74245674ae3f3e83e879ea802fb69ad), [`1675a24`](https://github.com/mastra-ai/mastra/commit/1675a240d52f3e522d10fef40cb4d65f88fc6a30), [`6a1c4ac`](https://github.com/mastra-ai/mastra/commit/6a1c4ac9fdd99f4c1254613ebf9a9bbd1822393a), [`5414420`](https://github.com/mastra-ai/mastra/commit/5414420b0c735fd82f419feb084e5a5a07356612)]:
  - @mastra/core@1.90.0-alpha.7
  - @mastra/slack@1.13.0-alpha.1

## 1.7.0-alpha.2

### Patch Changes

- Updated dependencies [[`07f43bd`](https://github.com/mastra-ai/mastra/commit/07f43bd7e84e57101d84143b5cdbefef8a87dedf), [`70dd38b`](https://github.com/mastra-ai/mastra/commit/70dd38bdb75a819155a1b4c49ba99612a1a56113), [`24530f7`](https://github.com/mastra-ai/mastra/commit/24530f77f6bacc91ad64409ac4cdd166574c9354), [`c1e3d38`](https://github.com/mastra-ai/mastra/commit/c1e3d3865d59b8204998e94cc0e01c6280320c2c)]:
  - @mastra/core@1.90.0-alpha.6
  - @mastra/mcp@2.13.1-alpha.0

## 1.7.0-alpha.1

### Minor Changes

- Expose fixed payload field values from the Connect event catalog. Open-ended fields return `undefined`. ([#33169](https://github.com/mastra-ai/mastra/pull/33169))

  ```ts
  import { eventFieldOptions } from '@mastra/connect';

  const states = eventFieldOptions('github', 'pull_request.state'); // ['closed', 'open']
  ```

### Patch Changes

- Updated dependencies [[`5a0a37e`](https://github.com/mastra-ai/mastra/commit/5a0a37e92473ebfe2b1b8cd3cf3947f17a21b4fd), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96), [`c384bb7`](https://github.com/mastra-ai/mastra/commit/c384bb7d605e8bad5511e9f7831cc0966c54a92b), [`7c6a095`](https://github.com/mastra-ai/mastra/commit/7c6a095d3f5319525d23f3e68fb94b0970ba9354), [`29ccfe1`](https://github.com/mastra-ai/mastra/commit/29ccfe1355c297cf7c55ee262dfc9d485f70f912), [`ad04404`](https://github.com/mastra-ai/mastra/commit/ad04404ffd0ba9db63c76177d3ec53fc7d9ab422), [`71aa24b`](https://github.com/mastra-ai/mastra/commit/71aa24b60e08550977ad38fad4d0370db2200e96)]:
  - @mastra/core@1.90.0-alpha.5
  - @mastra/slack@1.12.1-alpha.0

## 1.7.0-alpha.0

### Minor Changes

- `ConnectEventWorker` now keeps running when its subscription ends, and retries failing handlers. ([#31564](https://github.com/mastra-ai/mastra/pull/31564))

  When the subscription ends, for example because the events service refused the token, the worker logs it and subscribes again with backoff (starting at 1 second, doubling up to `maxReconnectDelayMs`, 30 seconds by default), resuming after the last event it handled. `after` and `afterTimestamp` only apply to the first subscription. If the service rejects the cursor, the worker starts at the newest event. `stop()` ends reconnection.

  A failing handler is retried before its event is logged and skipped: three attempts with backoff by default, set with `retry: { attempts, delayMs }`. A retry delay is capped at about 24.8 days, the longest Node's timers support.

  ```ts
  const connectEvents = new ConnectEventWorker(handlers, {
    retry: { attempts: 5, delayMs: 500 },
    maxReconnectDelayMs: 60_000,
  });
  ```

### Patch Changes

- Fixed importing `@mastra/connect` in projects that use zod 3. It failed with `z.looseObject is not a function`, which also broke `@mastra/platform` and the Mastra CLI's `mastra gateway` commands in those projects. ([#33054](https://github.com/mastra-ai/mastra/pull/33054))

- Updated dependencies [[`8f200bc`](https://github.com/mastra-ai/mastra/commit/8f200bc7fdd3eac3f3097f496654b52fac2c6536), [`118f940`](https://github.com/mastra-ai/mastra/commit/118f940963a8d17439fe9cdd40b801f27f36eb1e), [`03feec1`](https://github.com/mastra-ai/mastra/commit/03feec19ddfabcbcf44a5863b3b24440dfa9f3d4), [`9ab762d`](https://github.com/mastra-ai/mastra/commit/9ab762da1b497085b17f5b382bc77d114efaf4ac), [`f211f27`](https://github.com/mastra-ai/mastra/commit/f211f27d4086ee1f13d3c48ab16534fbff33c872), [`558f920`](https://github.com/mastra-ai/mastra/commit/558f9202ec78fa472e40fe59ff18baaa5b3ad05d), [`3401756`](https://github.com/mastra-ai/mastra/commit/34017564f9336c89c490d764220686a407c90c98)]:
  - @mastra/core@1.90.0-alpha.4

## 1.6.1

### Patch Changes

- Added `connectionConfig` to `createConnectSession`, for providers that need connection settings before a session can start, such as a self-hosted GitLab instance's hostname. ([#32505](https://github.com/mastra-ai/mastra/pull/32505))

  ```ts
  await connect.createConnectSession('gitlab-self-hosted', {
    connectionConfig: { hostname: 'gitlab.example.com' },
  });
  ```

- Fixed connecting a self-hosted GitLab instance from Factory failing with "A GitLab instance hostname is required" even when the hostname was filled in. ([#32505](https://github.com/mastra-ai/mastra/pull/32505))

- Updated dependencies [[`d4097b0`](https://github.com/mastra-ai/mastra/commit/d4097b040d8bb78f5b3603d20197c81446b0f431), [`0b3ae46`](https://github.com/mastra-ai/mastra/commit/0b3ae4693c43b8c897bd52cb30627d95adc72aca), [`6933bea`](https://github.com/mastra-ai/mastra/commit/6933beac61e8fcdee63ac951a351cdd2efa06eb1), [`f713d34`](https://github.com/mastra-ai/mastra/commit/f713d34d466545f48a02ccd58a06f1b72370cefc), [`b15906f`](https://github.com/mastra-ai/mastra/commit/b15906f76933bc095c4de110b17084fa775f2efd), [`74b4613`](https://github.com/mastra-ai/mastra/commit/74b461344300f563c5b0201047a958d76afd4d1d), [`96ea99e`](https://github.com/mastra-ai/mastra/commit/96ea99eb9004c61f2d4e594bc63c63c80fa3d33a), [`0bb5a7b`](https://github.com/mastra-ai/mastra/commit/0bb5a7bec594f5061c6b94889641145a70da6283), [`5f831b4`](https://github.com/mastra-ai/mastra/commit/5f831b4b1aebe87d27ac0d50ff64ede41bbde523), [`5cbf370`](https://github.com/mastra-ai/mastra/commit/5cbf3700480bd1198880f6fbccf34338c0a40dfd), [`171274b`](https://github.com/mastra-ai/mastra/commit/171274b4e2386f7d867c2da0a92b96d8097eb2e9), [`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`0fff81a`](https://github.com/mastra-ai/mastra/commit/0fff81aed7e3f1cd0e3f47f15ceadb96228e73c6), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`6040967`](https://github.com/mastra-ai/mastra/commit/6040967f04e77ad9614b2dc23c736b70d1751eee), [`6d12cb4`](https://github.com/mastra-ai/mastra/commit/6d12cb444bfab97a9f45378e784e0a5f2e594154), [`6942535`](https://github.com/mastra-ai/mastra/commit/694253537f56f74d7868aa922e35f14400f2fb32), [`775b68c`](https://github.com/mastra-ai/mastra/commit/775b68ced9b9ff7faae9a0699fedb4b629cbe827), [`9d7b811`](https://github.com/mastra-ai/mastra/commit/9d7b81121c50f1e31598bb1087ba5d0e93d07939), [`51d5e23`](https://github.com/mastra-ai/mastra/commit/51d5e231b62ea9af9e3385d0f641966f5bd9a1b4), [`603a3b0`](https://github.com/mastra-ai/mastra/commit/603a3b00d8caa41608af68e49c29a7d4d875a6cf), [`eb84cbd`](https://github.com/mastra-ai/mastra/commit/eb84cbd79af80c0748498131a848f4b269cf59e6), [`a620062`](https://github.com/mastra-ai/mastra/commit/a6200624911d83e0e22ead2bfadc2626aed98db3), [`bc8d1a8`](https://github.com/mastra-ai/mastra/commit/bc8d1a810d6054eb719b38ef4d349be3173b9c63), [`56ec86b`](https://github.com/mastra-ai/mastra/commit/56ec86b71613ccf3526df9522c60d3d67b626c9b), [`56ec86b`](https://github.com/mastra-ai/mastra/commit/56ec86b71613ccf3526df9522c60d3d67b626c9b), [`a8a7605`](https://github.com/mastra-ai/mastra/commit/a8a7605629639140b39a41dfe0d18ff1b78565fc), [`a8a7605`](https://github.com/mastra-ai/mastra/commit/a8a7605629639140b39a41dfe0d18ff1b78565fc), [`b8e38b9`](https://github.com/mastra-ai/mastra/commit/b8e38b9de090542c1d2719228fdf805dc3a68581), [`ecf73cb`](https://github.com/mastra-ai/mastra/commit/ecf73cb64bc6eb1299c85dc8e4b7d7b353800e97), [`2b18d8c`](https://github.com/mastra-ai/mastra/commit/2b18d8c0de765d17daf07dd5094cd3e0936d47e7), [`b591ba5`](https://github.com/mastra-ai/mastra/commit/b591ba5849d950f917fa2bcb8e262b698bc4d86a), [`79e3ba4`](https://github.com/mastra-ai/mastra/commit/79e3ba4e563ae28bade0f2a02d88c4d74660146d), [`cdf256f`](https://github.com/mastra-ai/mastra/commit/cdf256f1aa326f354dfe8f958cc191d262bc62f1), [`b92c7ed`](https://github.com/mastra-ai/mastra/commit/b92c7ed7633d3ddaa5828063d6fdec97f5796b3e), [`36c23b4`](https://github.com/mastra-ai/mastra/commit/36c23b49132903f9f0f3f2086070313c56805ebf), [`007a1b0`](https://github.com/mastra-ai/mastra/commit/007a1b0b07adb339fd56432792bd9d666541ea0f), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`68e7991`](https://github.com/mastra-ai/mastra/commit/68e7991988f47f09f7ae2b8c9a21da3db457edc4), [`166a7ce`](https://github.com/mastra-ai/mastra/commit/166a7ce3e9e16e8291ea90cd99631809ab6f5dd2), [`5cc43b1`](https://github.com/mastra-ai/mastra/commit/5cc43b155f9f11ed0f6d7b0fcd8a1e026407e9f1), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`6ac6d1d`](https://github.com/mastra-ai/mastra/commit/6ac6d1d258a0d9a9b21716469b97d4e303e53aa6), [`0c5e4c3`](https://github.com/mastra-ai/mastra/commit/0c5e4c3b4e12aae32e51ccdd6f03245df690bd22), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`b2bb835`](https://github.com/mastra-ai/mastra/commit/b2bb8356fef9f2cd053e86e82e5109d0c7e5fcbe), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`7e32655`](https://github.com/mastra-ai/mastra/commit/7e326558c1bdec0b80c84a5cc8842f33aa8a2873), [`7e32655`](https://github.com/mastra-ai/mastra/commit/7e326558c1bdec0b80c84a5cc8842f33aa8a2873), [`7e32655`](https://github.com/mastra-ai/mastra/commit/7e326558c1bdec0b80c84a5cc8842f33aa8a2873), [`24b3f40`](https://github.com/mastra-ai/mastra/commit/24b3f40a8d4bf6faedcdf76871aa8c3b58055099), [`55be849`](https://github.com/mastra-ai/mastra/commit/55be8494dd5dbbcc38c192bad4d8bad4434eac2b), [`55be849`](https://github.com/mastra-ai/mastra/commit/55be8494dd5dbbcc38c192bad4d8bad4434eac2b), [`0fc8f8c`](https://github.com/mastra-ai/mastra/commit/0fc8f8c5effecf351a20b227e5edfcc02c6e492a), [`0c5e4c3`](https://github.com/mastra-ai/mastra/commit/0c5e4c3b4e12aae32e51ccdd6f03245df690bd22), [`3e79b09`](https://github.com/mastra-ai/mastra/commit/3e79b09d6cc30b117386c34480386e04bd23993b), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`5d154bc`](https://github.com/mastra-ai/mastra/commit/5d154bc6b3b9cc323b2890bcd7bbf76e5de1f145), [`60d149f`](https://github.com/mastra-ai/mastra/commit/60d149f9f4ecba8a545041d8a61f768344d8377a), [`002f7c2`](https://github.com/mastra-ai/mastra/commit/002f7c27297b57b3f7e6391c82e0c29767f95a5c), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`002f7c2`](https://github.com/mastra-ai/mastra/commit/002f7c27297b57b3f7e6391c82e0c29767f95a5c), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`23b38f5`](https://github.com/mastra-ai/mastra/commit/23b38f561f69b6c97c58d72a5eb9df0d52e19408), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`a96a4a2`](https://github.com/mastra-ai/mastra/commit/a96a4a228d2bc7b3c5d793f3807dd7e3d56d9138), [`f41b669`](https://github.com/mastra-ai/mastra/commit/f41b6698de2c7a2df2153e469617f2857925e3c2), [`80d49e3`](https://github.com/mastra-ai/mastra/commit/80d49e35ba424e0fcda8b2299c93f1e271422b4d), [`b41952c`](https://github.com/mastra-ai/mastra/commit/b41952c79f119b62af1f3ac7d8d9d8915675b4b1), [`edd08ee`](https://github.com/mastra-ai/mastra/commit/edd08eec34f54ab1f886f18512828251963ddc27), [`28664c2`](https://github.com/mastra-ai/mastra/commit/28664c2afb7258994a7019a1932abf3c687d708b), [`b685438`](https://github.com/mastra-ai/mastra/commit/b68543805ca431c9d0b1e060f8b020ad70c94fe3), [`a331882`](https://github.com/mastra-ai/mastra/commit/a331882d0e9d61666c0606100c0c6ba750bd99c8), [`b2e953f`](https://github.com/mastra-ai/mastra/commit/b2e953fd8be265797eea665a0fd3b247f9a84b15), [`3355457`](https://github.com/mastra-ai/mastra/commit/335545787a5047201ed1875328b6e7319f78a0e0), [`de3c4ee`](https://github.com/mastra-ai/mastra/commit/de3c4ee67525e2058db7fd3b1276f3412ef758c9), [`0b3ae46`](https://github.com/mastra-ai/mastra/commit/0b3ae4693c43b8c897bd52cb30627d95adc72aca), [`8ce9eb2`](https://github.com/mastra-ai/mastra/commit/8ce9eb2426c3e784f58be0d4c6f4cd7add6bc2bc), [`dc37a6b`](https://github.com/mastra-ai/mastra/commit/dc37a6b10471b28f28bdc054c76d9d752d672d67), [`3922edf`](https://github.com/mastra-ai/mastra/commit/3922edf1c4ae0747b260180f41fc55af8182fcb4), [`0692d63`](https://github.com/mastra-ai/mastra/commit/0692d63d818effaa08df8e81d29e1b7541f75e40), [`cfc94ad`](https://github.com/mastra-ai/mastra/commit/cfc94ad261e873e244e950d06590ef8fc4e6bc6c), [`91aac8f`](https://github.com/mastra-ai/mastra/commit/91aac8f1818496b193e2fe295646e0f8596f6e6a), [`933841a`](https://github.com/mastra-ai/mastra/commit/933841a9f54ef944090a812d9dd092fc160e2d9a), [`12d05ca`](https://github.com/mastra-ai/mastra/commit/12d05caaa7446beb1ae2ae39dfae24762b4797bc), [`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`bc3b457`](https://github.com/mastra-ai/mastra/commit/bc3b457cdffe078952c45e144fa1e39ecd15677f), [`9b115fe`](https://github.com/mastra-ai/mastra/commit/9b115feb9d0d0f375d82f9bb075ca574ec90651b), [`0d798da`](https://github.com/mastra-ai/mastra/commit/0d798dab62607d73b05819b637d4e8ee01542c94), [`5dea390`](https://github.com/mastra-ai/mastra/commit/5dea39087e5355437e2eee965b23ba2c66463004), [`975fb0d`](https://github.com/mastra-ai/mastra/commit/975fb0dec6235ba9841c42b4a3c7b9d2a0bd20f6), [`7094b86`](https://github.com/mastra-ai/mastra/commit/7094b86b968072c946e2477f55926f648e364cbc), [`28f90fb`](https://github.com/mastra-ai/mastra/commit/28f90fb52911722620359550e8774fa60b6a6d41), [`54fbace`](https://github.com/mastra-ai/mastra/commit/54fbacebe4cd140ca248eb30822ad21d5da6c832), [`946fc32`](https://github.com/mastra-ai/mastra/commit/946fc32862fa4fbab435085185fe0edd4e8ce733), [`0295dbf`](https://github.com/mastra-ai/mastra/commit/0295dbf00411623317a20eebdac3299d00238846), [`3eaae72`](https://github.com/mastra-ai/mastra/commit/3eaae72c333d65346aa2d4ab309cff12414e0b1c), [`a34f901`](https://github.com/mastra-ai/mastra/commit/a34f901eb55e73325d9b5baef3293e779ecb3434), [`513ab0a`](https://github.com/mastra-ai/mastra/commit/513ab0a3f51984c463adb9178c270f16e209e41b), [`79e3ba4`](https://github.com/mastra-ai/mastra/commit/79e3ba4e563ae28bade0f2a02d88c4d74660146d), [`5d27003`](https://github.com/mastra-ai/mastra/commit/5d27003b443b90cc65aae20aa0421fb22575a26e), [`12d05ca`](https://github.com/mastra-ai/mastra/commit/12d05caaa7446beb1ae2ae39dfae24762b4797bc), [`cb07f65`](https://github.com/mastra-ai/mastra/commit/cb07f65ae58695d3328d7b601a642a871e305223), [`9f69314`](https://github.com/mastra-ai/mastra/commit/9f6931419805733adb7f25061b3fe43b5184373e), [`933841a`](https://github.com/mastra-ai/mastra/commit/933841a9f54ef944090a812d9dd092fc160e2d9a), [`361c853`](https://github.com/mastra-ai/mastra/commit/361c853070915977d69afd4d82c4728184328b65), [`5753939`](https://github.com/mastra-ai/mastra/commit/5753939fa2911a80a35534c6c0d9ed6603517d01), [`30121c0`](https://github.com/mastra-ai/mastra/commit/30121c09186530b8def105a90d97fa3db5acd2e5), [`74ed8ec`](https://github.com/mastra-ai/mastra/commit/74ed8ecec16a589d2adcee19ca7f886e97fc0b8e), [`9b230de`](https://github.com/mastra-ai/mastra/commit/9b230de5b75d8b3d4bb86c51be8e0f4f4a391d22), [`8ad4f8d`](https://github.com/mastra-ai/mastra/commit/8ad4f8d7d486eb89e70c1abbde95e2ef323e243b), [`96ea99e`](https://github.com/mastra-ai/mastra/commit/96ea99eb9004c61f2d4e594bc63c63c80fa3d33a), [`d333ff8`](https://github.com/mastra-ai/mastra/commit/d333ff8cf2a0eeb4338dfbc3c4587148db56420c), [`d1c69df`](https://github.com/mastra-ai/mastra/commit/d1c69df1d4227783c13b23dd5cf6ec9980ba9998), [`1759b69`](https://github.com/mastra-ai/mastra/commit/1759b6942b9733736018a655703ae2d504f5cc46), [`515b2e4`](https://github.com/mastra-ai/mastra/commit/515b2e421ccdd28605834a252c3349ed4ffbc2d9), [`6f9e7e8`](https://github.com/mastra-ai/mastra/commit/6f9e7e82408e6c466cae9cc2727f7d7b8a6a3ee8), [`4d167db`](https://github.com/mastra-ai/mastra/commit/4d167db092d3e6af82991da99f31475202631290), [`42c184e`](https://github.com/mastra-ai/mastra/commit/42c184eed72e6f5f5528c0ca4614ec84e368de03), [`bd11476`](https://github.com/mastra-ai/mastra/commit/bd11476b59b460559b3f200ff65c4a6b22c366ad), [`ed03b62`](https://github.com/mastra-ai/mastra/commit/ed03b622c9ab2056a80f54c175732c576b8f964c)]:
  - @mastra/core@1.88.0
  - @mastra/mcp@2.13.0
  - @mastra/slack@1.12.0

## 1.6.1-alpha.3

### Patch Changes

- Added `connectionConfig` to `createConnectSession`, for providers that need connection settings before a session can start, such as a self-hosted GitLab instance's hostname. ([#32505](https://github.com/mastra-ai/mastra/pull/32505))

  ```ts
  await connect.createConnectSession('gitlab-self-hosted', {
    connectionConfig: { hostname: 'gitlab.example.com' },
  });
  ```

- Fixed connecting a self-hosted GitLab instance from Factory failing with "A GitLab instance hostname is required" even when the hostname was filled in. ([#32505](https://github.com/mastra-ai/mastra/pull/32505))

- Updated dependencies [[`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`51d5e23`](https://github.com/mastra-ai/mastra/commit/51d5e231b62ea9af9e3385d0f641966f5bd9a1b4), [`edd08ee`](https://github.com/mastra-ai/mastra/commit/edd08eec34f54ab1f886f18512828251963ddc27), [`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`0d798da`](https://github.com/mastra-ai/mastra/commit/0d798dab62607d73b05819b637d4e8ee01542c94), [`7094b86`](https://github.com/mastra-ai/mastra/commit/7094b86b968072c946e2477f55926f648e364cbc)]:
  - @mastra/core@1.88.0-alpha.8

## 1.6.1-alpha.3

### Patch Changes

- Added `connectionConfig` to `createConnectSession`, for providers that need connection settings before a session can start, such as a self-hosted GitLab instance's hostname. ([#32505](https://github.com/mastra-ai/mastra/pull/32505))

  ```ts
  await connect.createConnectSession('gitlab-self-hosted', {
    connectionConfig: { hostname: 'gitlab.example.com' },
  });
  ```

- Fixed connecting a self-hosted GitLab instance from Factory failing with "A GitLab instance hostname is required" even when the hostname was filled in. ([#32505](https://github.com/mastra-ai/mastra/pull/32505))

- Updated dependencies [[`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`51d5e23`](https://github.com/mastra-ai/mastra/commit/51d5e231b62ea9af9e3385d0f641966f5bd9a1b4), [`edd08ee`](https://github.com/mastra-ai/mastra/commit/edd08eec34f54ab1f886f18512828251963ddc27), [`5897470`](https://github.com/mastra-ai/mastra/commit/589747091082e3c9530e5318e59c27411a314e77), [`0d798da`](https://github.com/mastra-ai/mastra/commit/0d798dab62607d73b05819b637d4e8ee01542c94), [`7094b86`](https://github.com/mastra-ai/mastra/commit/7094b86b968072c946e2477f55926f648e364cbc)]:
  - @mastra/core@1.88.0-alpha.8

## 1.6.1-alpha.2

### Patch Changes

- Updated dependencies [[`d4097b0`](https://github.com/mastra-ai/mastra/commit/d4097b040d8bb78f5b3603d20197c81446b0f431), [`0b3ae46`](https://github.com/mastra-ai/mastra/commit/0b3ae4693c43b8c897bd52cb30627d95adc72aca), [`6933bea`](https://github.com/mastra-ai/mastra/commit/6933beac61e8fcdee63ac951a351cdd2efa06eb1), [`b15906f`](https://github.com/mastra-ai/mastra/commit/b15906f76933bc095c4de110b17084fa775f2efd), [`74b4613`](https://github.com/mastra-ai/mastra/commit/74b461344300f563c5b0201047a958d76afd4d1d), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`6942535`](https://github.com/mastra-ai/mastra/commit/694253537f56f74d7868aa922e35f14400f2fb32), [`9d7b811`](https://github.com/mastra-ai/mastra/commit/9d7b81121c50f1e31598bb1087ba5d0e93d07939), [`a8a7605`](https://github.com/mastra-ai/mastra/commit/a8a7605629639140b39a41dfe0d18ff1b78565fc), [`a8a7605`](https://github.com/mastra-ai/mastra/commit/a8a7605629639140b39a41dfe0d18ff1b78565fc), [`b92c7ed`](https://github.com/mastra-ai/mastra/commit/b92c7ed7633d3ddaa5828063d6fdec97f5796b3e), [`467987f`](https://github.com/mastra-ai/mastra/commit/467987fdbbbe0fcba2c11c2621986e488b2b0686), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`6ac6d1d`](https://github.com/mastra-ai/mastra/commit/6ac6d1d258a0d9a9b21716469b97d4e303e53aa6), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`b2bb835`](https://github.com/mastra-ai/mastra/commit/b2bb8356fef9f2cd053e86e82e5109d0c7e5fcbe), [`16ca0e9`](https://github.com/mastra-ai/mastra/commit/16ca0e97c216b06ba62da5eea8efa03c1773abd1), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`0fc8f8c`](https://github.com/mastra-ai/mastra/commit/0fc8f8c5effecf351a20b227e5edfcc02c6e492a), [`3e79b09`](https://github.com/mastra-ai/mastra/commit/3e79b09d6cc30b117386c34480386e04bd23993b), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`002f7c2`](https://github.com/mastra-ai/mastra/commit/002f7c27297b57b3f7e6391c82e0c29767f95a5c), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`c5cc8eb`](https://github.com/mastra-ai/mastra/commit/c5cc8ebe039506a64e9068976c5f66f73fc1e238), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`002f7c2`](https://github.com/mastra-ai/mastra/commit/002f7c27297b57b3f7e6391c82e0c29767f95a5c), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`23b38f5`](https://github.com/mastra-ai/mastra/commit/23b38f561f69b6c97c58d72a5eb9df0d52e19408), [`efdd171`](https://github.com/mastra-ai/mastra/commit/efdd17145924eca970b2b6d79e05b81ef8f80d18), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`4cc204d`](https://github.com/mastra-ai/mastra/commit/4cc204dea5103ce46dc76d197a826e23dad04e9c), [`a96a4a2`](https://github.com/mastra-ai/mastra/commit/a96a4a228d2bc7b3c5d793f3807dd7e3d56d9138), [`b685438`](https://github.com/mastra-ai/mastra/commit/b68543805ca431c9d0b1e060f8b020ad70c94fe3), [`a331882`](https://github.com/mastra-ai/mastra/commit/a331882d0e9d61666c0606100c0c6ba750bd99c8), [`0b3ae46`](https://github.com/mastra-ai/mastra/commit/0b3ae4693c43b8c897bd52cb30627d95adc72aca), [`dc37a6b`](https://github.com/mastra-ai/mastra/commit/dc37a6b10471b28f28bdc054c76d9d752d672d67), [`91aac8f`](https://github.com/mastra-ai/mastra/commit/91aac8f1818496b193e2fe295646e0f8596f6e6a), [`54fbace`](https://github.com/mastra-ai/mastra/commit/54fbacebe4cd140ca248eb30822ad21d5da6c832), [`946fc32`](https://github.com/mastra-ai/mastra/commit/946fc32862fa4fbab435085185fe0edd4e8ce733), [`3eaae72`](https://github.com/mastra-ai/mastra/commit/3eaae72c333d65346aa2d4ab309cff12414e0b1c), [`513ab0a`](https://github.com/mastra-ai/mastra/commit/513ab0a3f51984c463adb9178c270f16e209e41b), [`361c853`](https://github.com/mastra-ai/mastra/commit/361c853070915977d69afd4d82c4728184328b65), [`9b230de`](https://github.com/mastra-ai/mastra/commit/9b230de5b75d8b3d4bb86c51be8e0f4f4a391d22), [`8ad4f8d`](https://github.com/mastra-ai/mastra/commit/8ad4f8d7d486eb89e70c1abbde95e2ef323e243b), [`d333ff8`](https://github.com/mastra-ai/mastra/commit/d333ff8cf2a0eeb4338dfbc3c4587148db56420c), [`d1c69df`](https://github.com/mastra-ai/mastra/commit/d1c69df1d4227783c13b23dd5cf6ec9980ba9998), [`515b2e4`](https://github.com/mastra-ai/mastra/commit/515b2e421ccdd28605834a252c3349ed4ffbc2d9), [`4d167db`](https://github.com/mastra-ai/mastra/commit/4d167db092d3e6af82991da99f31475202631290), [`42c184e`](https://github.com/mastra-ai/mastra/commit/42c184eed72e6f5f5528c0ca4614ec84e368de03)]:
  - @mastra/core@1.88.0-alpha.6
  - @mastra/slack@1.12.0-alpha.1

## 1.6.1-alpha.1

### Patch Changes

- Updated dependencies [[`0c5e4c3`](https://github.com/mastra-ai/mastra/commit/0c5e4c3b4e12aae32e51ccdd6f03245df690bd22), [`0c5e4c3`](https://github.com/mastra-ai/mastra/commit/0c5e4c3b4e12aae32e51ccdd6f03245df690bd22), [`60d149f`](https://github.com/mastra-ai/mastra/commit/60d149f9f4ecba8a545041d8a61f768344d8377a), [`de3c4ee`](https://github.com/mastra-ai/mastra/commit/de3c4ee67525e2058db7fd3b1276f3412ef758c9), [`12d05ca`](https://github.com/mastra-ai/mastra/commit/12d05caaa7446beb1ae2ae39dfae24762b4797bc), [`a34f901`](https://github.com/mastra-ai/mastra/commit/a34f901eb55e73325d9b5baef3293e779ecb3434), [`12d05ca`](https://github.com/mastra-ai/mastra/commit/12d05caaa7446beb1ae2ae39dfae24762b4797bc), [`5753939`](https://github.com/mastra-ai/mastra/commit/5753939fa2911a80a35534c6c0d9ed6603517d01)]:
  - @mastra/core@1.88.0-alpha.1
  - @mastra/slack@1.11.1-alpha.0

## 1.6.1-alpha.0

### Patch Changes

- Updated dependencies [[`f713d34`](https://github.com/mastra-ai/mastra/commit/f713d34d466545f48a02ccd58a06f1b72370cefc), [`96ea99e`](https://github.com/mastra-ai/mastra/commit/96ea99eb9004c61f2d4e594bc63c63c80fa3d33a), [`171274b`](https://github.com/mastra-ai/mastra/commit/171274b4e2386f7d867c2da0a92b96d8097eb2e9), [`0fff81a`](https://github.com/mastra-ai/mastra/commit/0fff81aed7e3f1cd0e3f47f15ceadb96228e73c6), [`603a3b0`](https://github.com/mastra-ai/mastra/commit/603a3b00d8caa41608af68e49c29a7d4d875a6cf), [`a620062`](https://github.com/mastra-ai/mastra/commit/a6200624911d83e0e22ead2bfadc2626aed98db3), [`bc8d1a8`](https://github.com/mastra-ai/mastra/commit/bc8d1a810d6054eb719b38ef4d349be3173b9c63), [`68e7991`](https://github.com/mastra-ai/mastra/commit/68e7991988f47f09f7ae2b8c9a21da3db457edc4), [`166a7ce`](https://github.com/mastra-ai/mastra/commit/166a7ce3e9e16e8291ea90cd99631809ab6f5dd2), [`28664c2`](https://github.com/mastra-ai/mastra/commit/28664c2afb7258994a7019a1932abf3c687d708b), [`3355457`](https://github.com/mastra-ai/mastra/commit/335545787a5047201ed1875328b6e7319f78a0e0), [`0692d63`](https://github.com/mastra-ai/mastra/commit/0692d63d818effaa08df8e81d29e1b7541f75e40), [`933841a`](https://github.com/mastra-ai/mastra/commit/933841a9f54ef944090a812d9dd092fc160e2d9a), [`28f90fb`](https://github.com/mastra-ai/mastra/commit/28f90fb52911722620359550e8774fa60b6a6d41), [`0295dbf`](https://github.com/mastra-ai/mastra/commit/0295dbf00411623317a20eebdac3299d00238846), [`933841a`](https://github.com/mastra-ai/mastra/commit/933841a9f54ef944090a812d9dd092fc160e2d9a), [`96ea99e`](https://github.com/mastra-ai/mastra/commit/96ea99eb9004c61f2d4e594bc63c63c80fa3d33a), [`1759b69`](https://github.com/mastra-ai/mastra/commit/1759b6942b9733736018a655703ae2d504f5cc46)]:
  - @mastra/core@1.88.0-alpha.0
  - @mastra/mcp@2.13.0-alpha.0

## 1.6.0

### Minor Changes

- Connect events from a connection that belongs to an end user now carry the connection's `resourceId`, so a handler can call the provider back as that user. `ConnectEventSignals` adds it to the default notification's metadata, so a `target` can route the event to that user's thread: ([#31363](https://github.com/mastra-ai/mastra/pull/31363))

  ```ts
  import { ConnectClient, ConnectEvents } from '@mastra/connect';

  const connect = new ConnectClient();

  for await (const event of new ConnectEvents()) {
    const client = event.resourceId ? connect.withResource(event.resourceId) : connect;
    await client.proxy(event.connectionId, { method: 'GET', path: '/user' });
  }
  ```

  Events from project-wide connections have no `resourceId`.

- Added `ConnectEventSignals`, a signal provider that sends provider webhook events from a project's Connect connections to an agent as notification signals. Choose which providers and event types reach the agent, and which thread each event goes to: ([#31363](https://github.com/mastra-ai/mastra/pull/31363))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { ConnectEventSignals } from '@mastra/connect';

  const signals = new ConnectEventSignals({
    events: { github: ['pull_request.opened'], linear: true },
    target: event => ({ threadId: `${event.provider}:${event.connectionId}`, resourceId: 'team-ops' }),
    notification: event =>
      event.provider === 'github' ? { summary: `PR opened: ${event.payload.pull_request.title}` } : undefined,
    // At most 5 events per connection wake the agent each minute.
    rateLimit: { limit: 5, windowMs: 60_000 },
  });

  const agent = new Agent({ id: 'ops', name: 'Ops', instructions, model, signals: [signals] });
  ```

  Without `events`, every event is sent. A provider with typed payloads only sends the event types Connect has types for, so `target` and `notification` get a typed payload once they check `provider` and `eventType`. Unverified events are dropped unless `includeUnverified` is set, and a redelivered webhook doesn't notify twice.

  `rateLimit` caps how many events of one connection can wake an idle agent in a window, so a burst of webhooks can't start a model run per event. Events past the limit are still stored on the thread, marked `rateLimited` in their metadata, and the agent sees them on its next run. Events whose target never wakes the agent (`ifIdle.behavior` of `persist` or `discard`) don't count.

- Added `ConnectEventWorker`, a Mastra worker that handles provider webhook events on a project's Connect connections. Pass it handlers keyed by provider: a function for all of a provider's events, or an object with a function per event type. Each handler gets the event, the Mastra instance, its logger and a `ConnectClient` for the project: ([#31520](https://github.com/mastra-ai/mastra/pull/31520))

  ```ts
  import { Mastra } from '@mastra/core/mastra';
  import { ConnectEventWorker } from '@mastra/connect';

  const connectEvents = new ConnectEventWorker({
    github: {
      'pull_request.opened': async ({ event, mastra }) => {
        // A run id from the delivery id, so a redelivered webhook doesn't start a second run.
        const run = await mastra.getWorkflow('reviewPullRequest').createRun({
          runId: `github:${event.sourceEventId ?? event.id}`,
          resourceId: event.resourceId,
        });
        if (run.workflowRunStatus === 'pending') {
          await run.startAsync({
            inputData: { repo: event.payload.repository.full_name, number: event.payload.number },
          });
        }
      },
    },
    linear: async ({ event, logger }) => {
      logger.info('Linear event', { eventType: event.eventType });
    },
  });

  export const mastra = new Mastra({ workflows: { reviewPullRequest }, workers: [connectEvents] });
  ```

  The worker only receives the providers and event types it has handlers for. Handlers for event types Connect has types for get typed payloads, and an object of handlers only accepts that provider's event types. When an event's connection belongs to an end user, `connect` is scoped to the event's `resourceId`. Events from different connections are handled concurrently, and one connection's events one at a time, in order. Unverified events are skipped unless `includeUnverified` is set. A failing handler is logged and the worker moves on. Delivery is at least once: the cursor only moves past an event once it and every earlier event have been handled, so handlers should tolerate seeing an event twice.

- Added an Exa toolset with 3 tools. Agents can search the web, optionally with each result's text, highlights, or summary; read the contents of pages by URL; and answer questions with cited sources. ([#31534](https://github.com/mastra-ai/mastra/pull/31534))

  ```typescript
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  export const researchAgent = new Agent({
    id: 'research-agent',
    name: 'Research agent',
    instructions: 'You research questions on the web and cite your sources.',
    model: 'openai/gpt-6-luna',
    tools: tools({ providers: ['exa'] }),
  });
  ```

- Added typed payloads for Connect events, and an `events` filter on `ConnectEvents`. Pick providers and event types, and checking `provider` and `eventType` types the `payload` from the provider's published contract. Payloads are typed for Clerk, ElevenLabs, Fireflies, GitHub, GitLab, HubSpot, incident.io, Jira, Linear, Notion, OpenAI, Outlook, Resend, SendGrid, Slack, Supabase, Telegram, WorkOS and Zendesk: ([#31363](https://github.com/mastra-ai/mastra/pull/31363))

  ```ts
  import { ConnectEvents } from '@mastra/connect';

  for await (const event of new ConnectEvents({ events: { github: ['pull_request.opened'], linear: true } })) {
    if (event.provider === 'github') {
      console.log(event.payload.pull_request.title);
    } else if (event.eventType === 'Issue.create') {
      console.log(event.payload.data.title);
    }
  }
  ```

  A provider with typed payloads only delivers the event types Connect has types for, and only payloads that parsed as JSON, so every event it delivers has a typed payload. Unverified events are dropped unless `includeUnverified` is set. An event with no payload is treated like one that didn't parse. To type another provider's events, extend the `ConnectEventPayloads` interface with `declare module '@mastra/connect'` and list its event types in `events`; `true` delivers all of such a provider's events, untyped. To type more events of a typed provider, extend its map, such as `SlackWebhookPayloads`, the same way, and list the new event type in `events`.

  **Breaking:** `ConnectEvents` now drops unverified events unless `includeUnverified` is set, and drops event types of a typed provider that Connect has no type for unless they are listed in `events`. `ConnectEvent`'s `integrationId` field is renamed to `provider`, and the `ConnectEventIntegration` type to `ConnectEventProvider`:

  ```ts
  // Before
  await handle(event.integrationId, event.eventType, event.payload);

  // After
  await handle(event.provider, event.eventType, event.payload);
  ```

  `ConnectEvent` is now a union of the typed events and `UntypedConnectEvent`, so an interface can no longer extend it. Extend `UntypedConnectEvent` instead.

- Renamed `connectEventFields()` to `eventFields()`, and added `eventTypes(provider)`, which lists the event types of a provider that have built-in filterable fields. Use it to offer an agent the event types it can filter by payload field. Connect can still deliver other event types, such as those of custom providers, which this list leaves out. ([#31893](https://github.com/mastra-ai/mastra/pull/31893))

  ```typescript
  import { eventTypes, eventFields } from '@mastra/connect';

  for (const eventType of eventTypes('github')) {
    console.log(eventType, eventFields('github', eventType));
  }
  ```

- Added `eventFields()`, `unknownConnectEventFields()` and `matchesConnectEventFields()` for filtering Connect events by payload field. Connect now lists the filterable fields of every event type that has payload types, so an agent can choose at runtime which events it wants, such as reviews on one pull request, and have unknown fields rejected. ([#31800](https://github.com/mastra-ai/mastra/pull/31800))

  ```ts
  import { matchesConnectEventFields, unknownConnectEventFields } from '@mastra/connect';

  const filters = { 'repository.full_name': 'acme/app', 'pull_request.number': 12 };
  unknownConnectEventFields('github', 'pull_request_review.submitted', filters); // []
  matchesConnectEventFields(event.payload, filters); // true for reviews on acme/app#12
  ```

### Patch Changes

- Updated dependencies [[`d2ac0b7`](https://github.com/mastra-ai/mastra/commit/d2ac0b705c184143ae9af79ffad282fbdd90fc6f), [`dd7747f`](https://github.com/mastra-ai/mastra/commit/dd7747f8dc6ff8d832b09d9d36c8888a9de03b9a), [`5802c25`](https://github.com/mastra-ai/mastra/commit/5802c259bfc26cd299618f8643bc3e7583c0a1f9), [`0aec008`](https://github.com/mastra-ai/mastra/commit/0aec008954c873153e6037f1d11b26d1a3156d87), [`bd6e62f`](https://github.com/mastra-ai/mastra/commit/bd6e62fe098784b149d7d04948bc66ca68108d0b), [`b712b6a`](https://github.com/mastra-ai/mastra/commit/b712b6a7cc0d7018ffbfad70712554cadf1079fa), [`4a1c226`](https://github.com/mastra-ai/mastra/commit/4a1c226ac44fc30cba440b4a89d8b53be496723c), [`144991c`](https://github.com/mastra-ai/mastra/commit/144991c6ddf6789723787e638e12151ee26ede60), [`dc78e49`](https://github.com/mastra-ai/mastra/commit/dc78e49845d7e5bfc2aa826b24e9a104f9428c33), [`ca7ab94`](https://github.com/mastra-ai/mastra/commit/ca7ab94843bdb14086704dad149b54d275ed92ca), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`6af07e7`](https://github.com/mastra-ai/mastra/commit/6af07e76acda2c15c9b85675a428baab774d8606), [`bc0dd40`](https://github.com/mastra-ai/mastra/commit/bc0dd406fa41f26352eb1ffbcfb00af359d4a92d), [`08aa711`](https://github.com/mastra-ai/mastra/commit/08aa711441f2bf357760290bef15ba51d59c800e), [`9a6be2d`](https://github.com/mastra-ai/mastra/commit/9a6be2d940906b37b573bbf14fdd6ee7633e4c5e), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ee2b8af`](https://github.com/mastra-ai/mastra/commit/ee2b8afe4148aef7e3d6ec5fe107d605ea308cc9), [`a76d63d`](https://github.com/mastra-ai/mastra/commit/a76d63d540e22376503f4a5339f22d1bef877fa0), [`5b6b459`](https://github.com/mastra-ai/mastra/commit/5b6b459451adc0f5ec275facbd768fd64fb1db75), [`384327e`](https://github.com/mastra-ai/mastra/commit/384327ef510713716a5a4d55421a9bd74943336f), [`d2ed103`](https://github.com/mastra-ai/mastra/commit/d2ed10388e77221980b625c18ab6e545f38506a8), [`7e1eab0`](https://github.com/mastra-ai/mastra/commit/7e1eab088a61f88cd7875bf50118ff3223b5efd7), [`b301361`](https://github.com/mastra-ai/mastra/commit/b30136118c99e19364b284ddf428dfde0db44296), [`54193f0`](https://github.com/mastra-ai/mastra/commit/54193f01eb2ac29739d4efc96356a5da0884ac58), [`1fca5f5`](https://github.com/mastra-ai/mastra/commit/1fca5f5663ba9ebbfac5e404cb10cd8ee551102d), [`116f675`](https://github.com/mastra-ai/mastra/commit/116f6755907feea0c97d78c0b9d22fe0df436823), [`de5b856`](https://github.com/mastra-ai/mastra/commit/de5b85636a38a31ded30a2d39ee4db8fa30e5a42), [`95ac6b8`](https://github.com/mastra-ai/mastra/commit/95ac6b8544b9dc660911f6dae0612c98ffb2d549), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`a3f4b70`](https://github.com/mastra-ai/mastra/commit/a3f4b7031cb915c4b68eb2c32825998df2cd34b4), [`44e6a17`](https://github.com/mastra-ai/mastra/commit/44e6a1769ed96ad489a5cd2cd9afb22d739be16e), [`e14647c`](https://github.com/mastra-ai/mastra/commit/e14647cc665d255da0800d310f2db1f1913b0385), [`5af764a`](https://github.com/mastra-ai/mastra/commit/5af764a61c49ccb7587ab45afc82e8c65830f419), [`f19b0cf`](https://github.com/mastra-ai/mastra/commit/f19b0cf20c347921358943bb70c14051493088de), [`883b624`](https://github.com/mastra-ai/mastra/commit/883b6242ef60ca94e1f261e5ac3e7843532b700b), [`c2b28d4`](https://github.com/mastra-ai/mastra/commit/c2b28d49a7ba6e0339b694e22607869f75b1dd04), [`a5b8a78`](https://github.com/mastra-ai/mastra/commit/a5b8a782708b1bbb1c5b132a2f8de8c0b0145415), [`4fb02e4`](https://github.com/mastra-ai/mastra/commit/4fb02e4f6205d7ee6f1335279ac09841d2482d13), [`f7bac35`](https://github.com/mastra-ai/mastra/commit/f7bac35ff57636ded41b43f7c73518f0c2672a82), [`06bb991`](https://github.com/mastra-ai/mastra/commit/06bb991846cd9b703ce25713e8f0d4c858b10326), [`d6f54c1`](https://github.com/mastra-ai/mastra/commit/d6f54c1a148edc2d605b3a4c9194d30a85929320), [`a5b8a78`](https://github.com/mastra-ai/mastra/commit/a5b8a782708b1bbb1c5b132a2f8de8c0b0145415), [`a0723ef`](https://github.com/mastra-ai/mastra/commit/a0723efab8c9d3c05b04863fb10e0727a0e9205f), [`a6860f9`](https://github.com/mastra-ai/mastra/commit/a6860f943de6c4d5557b7953a4be8db9785c4b3e), [`4ffffaf`](https://github.com/mastra-ai/mastra/commit/4ffffaf5cac84e06caeb94be4d7f1a545d39bcb2), [`082403c`](https://github.com/mastra-ai/mastra/commit/082403c9f342947e3dedb0e9627730c1e72d4886), [`42faaae`](https://github.com/mastra-ai/mastra/commit/42faaaecd840fc713abb3fbce82ec7162d6c11be), [`5802c25`](https://github.com/mastra-ai/mastra/commit/5802c259bfc26cd299618f8643bc3e7583c0a1f9), [`6208dca`](https://github.com/mastra-ai/mastra/commit/6208dca7b29881679c62c133bc21d9d19e951e43), [`b8ef62f`](https://github.com/mastra-ai/mastra/commit/b8ef62f268642d2a06db335bda92f76ba7d8ce01), [`a414673`](https://github.com/mastra-ai/mastra/commit/a414673fc9f725e40ec24cfc83eb84554ed514a2), [`3f626c1`](https://github.com/mastra-ai/mastra/commit/3f626c1a259a229b82231d8319e073c00ca3955b), [`18439ea`](https://github.com/mastra-ai/mastra/commit/18439ea68fd5b009119e80af05cabc5ce5004c2b), [`237add3`](https://github.com/mastra-ai/mastra/commit/237add377a4006b02336800155140ccfb9cd86d3), [`21aee63`](https://github.com/mastra-ai/mastra/commit/21aee631dbb59e843b265706438865928185d500), [`2fa9b3e`](https://github.com/mastra-ai/mastra/commit/2fa9b3e0396ccadc359eb562c32588d7dfad88b4), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`3f5abf5`](https://github.com/mastra-ai/mastra/commit/3f5abf5a32d7eb95af6fa0dfbd48061c746e572c), [`98bc9a1`](https://github.com/mastra-ai/mastra/commit/98bc9a1af6a4975a6d1f4242aa1a692560aa1373), [`375becd`](https://github.com/mastra-ai/mastra/commit/375becd9bb78b006b8e4fd3c3510cc1ae6f2d3ab), [`cfa1aea`](https://github.com/mastra-ai/mastra/commit/cfa1aea7e917c810c21705fa197af7c832d0b951), [`b15af8b`](https://github.com/mastra-ai/mastra/commit/b15af8be275465422d016ebba2882ee5252a69e2), [`fce943e`](https://github.com/mastra-ai/mastra/commit/fce943e09a6762617cd4fa4bd32b48ae62ac6bfe), [`1e5e2b7`](https://github.com/mastra-ai/mastra/commit/1e5e2b7a20649896aaae9d2ed646413018e28a94), [`73b6375`](https://github.com/mastra-ai/mastra/commit/73b6375020f0101aa8d34de03bbb92f693892105), [`67c1571`](https://github.com/mastra-ai/mastra/commit/67c15714862bbc881bb5191a079abc39ec62c45e), [`ab3f19d`](https://github.com/mastra-ai/mastra/commit/ab3f19dad1e65ad176c97e71ffacad5d5b5fd773), [`17cfd26`](https://github.com/mastra-ai/mastra/commit/17cfd2613995be04e9f3ab8a1b91d4d0a26ae800), [`a6dfa7b`](https://github.com/mastra-ai/mastra/commit/a6dfa7b8cde36c40fe54e34d01350c7eeae2d918), [`2c554a7`](https://github.com/mastra-ai/mastra/commit/2c554a705f5f6a08ee53baae6d580b72e130a5ae), [`3a013e6`](https://github.com/mastra-ai/mastra/commit/3a013e6a0945daf521de15a86f00d6377a8534bf), [`04b03dd`](https://github.com/mastra-ai/mastra/commit/04b03dd6a50a60cc900f255485f8993ade206a35), [`2d35c78`](https://github.com/mastra-ai/mastra/commit/2d35c78da97db7d3ce5570882cac441a51f4386a), [`c5a632e`](https://github.com/mastra-ai/mastra/commit/c5a632e892d70f330de4bc2bf5a9054b91186405), [`b7e3238`](https://github.com/mastra-ai/mastra/commit/b7e32387d76c5da7267ec3101b0f8ccf173f4dcf), [`d1344b1`](https://github.com/mastra-ai/mastra/commit/d1344b110806fe450aba5c415dbc9cc7e51b154b), [`ac61438`](https://github.com/mastra-ai/mastra/commit/ac614383ce0820e63cac4d4c8ab86ca61317c9dc), [`ac61438`](https://github.com/mastra-ai/mastra/commit/ac614383ce0820e63cac4d4c8ab86ca61317c9dc), [`c515708`](https://github.com/mastra-ai/mastra/commit/c515708726842a39883633b6ddac1d454c068f62), [`28d347a`](https://github.com/mastra-ai/mastra/commit/28d347ac3c7d189adfec4cee7c143fdd3ba21994), [`4708010`](https://github.com/mastra-ai/mastra/commit/4708010a263c73d266be55791a7ca3ff691b295b), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`b6df61e`](https://github.com/mastra-ai/mastra/commit/b6df61eec51f6352696c7eca45beadf00f794230), [`85caa02`](https://github.com/mastra-ai/mastra/commit/85caa02cf85c9af8cfa6e41ae9bf01d99c32f7c4), [`5efd2d3`](https://github.com/mastra-ai/mastra/commit/5efd2d32d1d1ebe88e6e29332830dbde1068d4eb), [`491d9fc`](https://github.com/mastra-ai/mastra/commit/491d9fc1397ea9b691eb293c7b05f0c47f51a051), [`8e6419a`](https://github.com/mastra-ai/mastra/commit/8e6419a973018b04109374a445c791b8e4feb7ec), [`c48d6c1`](https://github.com/mastra-ai/mastra/commit/c48d6c11aaf39db49716e95b3daa237e1af0a5d9), [`db856a5`](https://github.com/mastra-ai/mastra/commit/db856a5c18b6942c774e11f5c8337c5397e9eb1f), [`0e27198`](https://github.com/mastra-ai/mastra/commit/0e27198791549ae6a4d4e64e24ba8c2b56afde46), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`c1540b7`](https://github.com/mastra-ai/mastra/commit/c1540b7d19313b109e5b11cac4a4bc1289e63b88), [`ad02b1c`](https://github.com/mastra-ai/mastra/commit/ad02b1c61743b71d32728947a2d7c0ab1700d1b5), [`127897c`](https://github.com/mastra-ai/mastra/commit/127897c8573c62cdedad921b4ad33138b25f181c), [`0a31d4d`](https://github.com/mastra-ai/mastra/commit/0a31d4d07d94ced97d5e06c6e8abc722d50f266a), [`afdf069`](https://github.com/mastra-ai/mastra/commit/afdf069f29d34a2d51b7e458b071c42d23e6b2c4), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`d890f2d`](https://github.com/mastra-ai/mastra/commit/d890f2dacbb5f62fe809ed165e42278810eb66bd), [`acb4977`](https://github.com/mastra-ai/mastra/commit/acb497763a965d84e2c16304d8a71dd68de1616a), [`da66164`](https://github.com/mastra-ai/mastra/commit/da66164f2827ee6cee59d1691a2c78e58601cf2f), [`3a325bb`](https://github.com/mastra-ai/mastra/commit/3a325bb29be1bf6f64dd06b3c129a64a2b706069), [`9df8504`](https://github.com/mastra-ai/mastra/commit/9df85040c1cd4531ef9917dc27f14ece718b37a7), [`7390633`](https://github.com/mastra-ai/mastra/commit/7390633cdbc9069672715259ca3830faab54df89), [`f41e8cc`](https://github.com/mastra-ai/mastra/commit/f41e8cc42c94c9544b7f89da2d88834a6d91124f), [`c48d6c1`](https://github.com/mastra-ai/mastra/commit/c48d6c11aaf39db49716e95b3daa237e1af0a5d9), [`d340a72`](https://github.com/mastra-ai/mastra/commit/d340a724b6cbcdae259ac64227145e5a6184834a), [`5daedd3`](https://github.com/mastra-ai/mastra/commit/5daedd3a49ed075d6341e0f54fa7cabfd549b6e2), [`df86ee5`](https://github.com/mastra-ai/mastra/commit/df86ee5ed1c05315b3173b0d78a0ab6792fb1af9), [`4fd8124`](https://github.com/mastra-ai/mastra/commit/4fd81247acae09d46bdd1498b1d8d99cc8ecbdb1), [`a632bca`](https://github.com/mastra-ai/mastra/commit/a632bca5a5203ab0be8eb663f4ab392f24460224), [`f01e583`](https://github.com/mastra-ai/mastra/commit/f01e583f76a4e28d6fe617d34c5f044d436b6dd4), [`5793d03`](https://github.com/mastra-ai/mastra/commit/5793d03b44a6e59a8a63873ed2a0ddc1b9a20a4d), [`8e41742`](https://github.com/mastra-ai/mastra/commit/8e41742098628f8364ef149c0cc7250c04d0efd0), [`fafdbd6`](https://github.com/mastra-ai/mastra/commit/fafdbd69668cad426aa83895c0b0287d399ddc93), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`d74bfef`](https://github.com/mastra-ai/mastra/commit/d74bfef892a6e3b5eb9f7c455e7f1deb36da6e44), [`178e12f`](https://github.com/mastra-ai/mastra/commit/178e12fbeabbe096418e63a9eab4a1153cc61d89), [`b8abc19`](https://github.com/mastra-ai/mastra/commit/b8abc194aa0929373666fe6e40f681149e493a2a), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`9de2483`](https://github.com/mastra-ai/mastra/commit/9de24839be8a44477b56c61a9878282781b12c84), [`99068bb`](https://github.com/mastra-ai/mastra/commit/99068bbc5102b78aeb1038f0cb0b1e63054d32e8), [`a76d63d`](https://github.com/mastra-ai/mastra/commit/a76d63d540e22376503f4a5339f22d1bef877fa0), [`cbcf337`](https://github.com/mastra-ai/mastra/commit/cbcf337aabfc0a0f8ea9387d5b06bd893021ff6f), [`9100eb8`](https://github.com/mastra-ai/mastra/commit/9100eb8a78c79046d0001541734fc769254f7119), [`6bc2168`](https://github.com/mastra-ai/mastra/commit/6bc2168c764005fc5bf45a850e29602acdae5d7a), [`9047217`](https://github.com/mastra-ai/mastra/commit/904721797d4576fdd0afaabee7da8fc7e5a72792), [`3f526af`](https://github.com/mastra-ai/mastra/commit/3f526aff4a2d59f1dc4bb778e7181cdedd954ec0), [`ac61438`](https://github.com/mastra-ai/mastra/commit/ac614383ce0820e63cac4d4c8ab86ca61317c9dc), [`cbcf337`](https://github.com/mastra-ai/mastra/commit/cbcf337aabfc0a0f8ea9387d5b06bd893021ff6f), [`c18b1d2`](https://github.com/mastra-ai/mastra/commit/c18b1d2f9216d0c347d6c497288270e89267d248), [`6e8c4df`](https://github.com/mastra-ai/mastra/commit/6e8c4dfa295630a7396092467af53d9b4ae4e70d), [`b9ffc8f`](https://github.com/mastra-ai/mastra/commit/b9ffc8fc080a0295efa5c0f0769f7046c61a3a4c), [`b5a9b64`](https://github.com/mastra-ai/mastra/commit/b5a9b6439ac4fbdd42a9fa1e0689ea10f58ae5db), [`db856a5`](https://github.com/mastra-ai/mastra/commit/db856a5c18b6942c774e11f5c8337c5397e9eb1f), [`20d88c3`](https://github.com/mastra-ai/mastra/commit/20d88c33385b4cc8b1830eac96bb4c9504efb11e), [`0d5613a`](https://github.com/mastra-ai/mastra/commit/0d5613a29c62d540370a72c485efff4059e151f8), [`ac3296e`](https://github.com/mastra-ai/mastra/commit/ac3296e1c9f5ad80574eb3518323243da29634d4), [`74968b7`](https://github.com/mastra-ai/mastra/commit/74968b7bd46eddfc04288f64bb93de4bc57617a6), [`b39268a`](https://github.com/mastra-ai/mastra/commit/b39268a638ed767afb1acd914b06beffb9debbaf), [`70daf9a`](https://github.com/mastra-ai/mastra/commit/70daf9acfb7e69ed3921eb7d8b0250cce318330f), [`4af262e`](https://github.com/mastra-ai/mastra/commit/4af262e9c0c47e414cfe0cbc9e0c61275a7441bc), [`b5755a5`](https://github.com/mastra-ai/mastra/commit/b5755a5e10386f424c3ec76663ea6a57543c648a), [`f62d4fe`](https://github.com/mastra-ai/mastra/commit/f62d4fea8a8e9e182248e007cf1d5023e2fd0481), [`d060e09`](https://github.com/mastra-ai/mastra/commit/d060e09cb1f457f4528dab752d6725adcf1a2c9a), [`d66b3f1`](https://github.com/mastra-ai/mastra/commit/d66b3f151be25128500d1d1acd1d9701b191b623), [`070f0ff`](https://github.com/mastra-ai/mastra/commit/070f0ff7582b84119f304db014ba3f3d6d937142)]:
  - @mastra/core@1.87.0
  - @mastra/mcp@2.12.0
  - @mastra/slack@1.11.0
  - @mastra/teams@0.1.7

## 1.6.0-alpha.5

### Patch Changes

- Updated dependencies [[`c18b1d2`](https://github.com/mastra-ai/mastra/commit/c18b1d2f9216d0c347d6c497288270e89267d248)]:
  - @mastra/teams@0.1.7-alpha.0

## 1.6.0-alpha.4

### Minor Changes

- Renamed `connectEventFields()` to `eventFields()`, and added `eventTypes(provider)`, which lists the event types of a provider that have built-in filterable fields. Use it to offer an agent the event types it can filter by payload field. Connect can still deliver other event types, such as those of custom providers, which this list leaves out. ([#31893](https://github.com/mastra-ai/mastra/pull/31893))

  ```typescript
  import { eventTypes, eventFields } from '@mastra/connect';

  for (const eventType of eventTypes('github')) {
    console.log(eventType, eventFields('github', eventType));
  }
  ```

### Patch Changes

- Updated dependencies [[`4a1c226`](https://github.com/mastra-ai/mastra/commit/4a1c226ac44fc30cba440b4a89d8b53be496723c), [`144991c`](https://github.com/mastra-ai/mastra/commit/144991c6ddf6789723787e638e12151ee26ede60), [`a76d63d`](https://github.com/mastra-ai/mastra/commit/a76d63d540e22376503f4a5339f22d1bef877fa0), [`d2ed103`](https://github.com/mastra-ai/mastra/commit/d2ed10388e77221980b625c18ab6e545f38506a8), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`f7bac35`](https://github.com/mastra-ai/mastra/commit/f7bac35ff57636ded41b43f7c73518f0c2672a82), [`42faaae`](https://github.com/mastra-ai/mastra/commit/42faaaecd840fc713abb3fbce82ec7162d6c11be), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`2c554a7`](https://github.com/mastra-ai/mastra/commit/2c554a705f5f6a08ee53baae6d580b72e130a5ae), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`c48d6c1`](https://github.com/mastra-ai/mastra/commit/c48d6c11aaf39db49716e95b3daa237e1af0a5d9), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`cff31fd`](https://github.com/mastra-ai/mastra/commit/cff31fd0a5e5075310629facdabcd3e25f69a707), [`f41e8cc`](https://github.com/mastra-ai/mastra/commit/f41e8cc42c94c9544b7f89da2d88834a6d91124f), [`c48d6c1`](https://github.com/mastra-ai/mastra/commit/c48d6c11aaf39db49716e95b3daa237e1af0a5d9), [`df86ee5`](https://github.com/mastra-ai/mastra/commit/df86ee5ed1c05315b3173b0d78a0ab6792fb1af9), [`ee61210`](https://github.com/mastra-ai/mastra/commit/ee61210b481757626d6add9423a87bde1ec01019), [`a76d63d`](https://github.com/mastra-ai/mastra/commit/a76d63d540e22376503f4a5339f22d1bef877fa0), [`b9ffc8f`](https://github.com/mastra-ai/mastra/commit/b9ffc8fc080a0295efa5c0f0769f7046c61a3a4c), [`74968b7`](https://github.com/mastra-ai/mastra/commit/74968b7bd46eddfc04288f64bb93de4bc57617a6), [`b39268a`](https://github.com/mastra-ai/mastra/commit/b39268a638ed767afb1acd914b06beffb9debbaf), [`d060e09`](https://github.com/mastra-ai/mastra/commit/d060e09cb1f457f4528dab752d6725adcf1a2c9a)]:
  - @mastra/core@1.87.0-alpha.13
  - @mastra/mcp@2.12.0-alpha.2

## 1.6.0-alpha.3

### Minor Changes

- Added `connectEventFields()`, `unknownConnectEventFields()` and `matchesConnectEventFields()` for filtering Connect events by payload field. Connect now lists the filterable fields of every event type that has payload types, so an agent can choose at runtime which events it wants, such as reviews on one pull request, and have unknown fields rejected. ([#31800](https://github.com/mastra-ai/mastra/pull/31800))

  ```ts
  import { matchesConnectEventFields, unknownConnectEventFields } from '@mastra/connect';

  const filters = { 'repository.full_name': 'acme/app', 'pull_request.number': 12 };
  unknownConnectEventFields('github', 'pull_request_review.submitted', filters); // []
  matchesConnectEventFields(event.payload, filters); // true for reviews on acme/app#12
  ```

### Patch Changes

- Updated dependencies [[`54193f0`](https://github.com/mastra-ai/mastra/commit/54193f01eb2ac29739d4efc96356a5da0884ac58), [`a3f4b70`](https://github.com/mastra-ai/mastra/commit/a3f4b7031cb915c4b68eb2c32825998df2cd34b4), [`375becd`](https://github.com/mastra-ai/mastra/commit/375becd9bb78b006b8e4fd3c3510cc1ae6f2d3ab), [`b7e3238`](https://github.com/mastra-ai/mastra/commit/b7e32387d76c5da7267ec3101b0f8ccf173f4dcf), [`db856a5`](https://github.com/mastra-ai/mastra/commit/db856a5c18b6942c774e11f5c8337c5397e9eb1f), [`99068bb`](https://github.com/mastra-ai/mastra/commit/99068bbc5102b78aeb1038f0cb0b1e63054d32e8), [`6bc2168`](https://github.com/mastra-ai/mastra/commit/6bc2168c764005fc5bf45a850e29602acdae5d7a), [`db856a5`](https://github.com/mastra-ai/mastra/commit/db856a5c18b6942c774e11f5c8337c5397e9eb1f)]:
  - @mastra/core@1.87.0-alpha.12

## 1.6.0-alpha.2

### Patch Changes

- Updated dependencies [[`b712b6a`](https://github.com/mastra-ai/mastra/commit/b712b6a7cc0d7018ffbfad70712554cadf1079fa), [`44e6a17`](https://github.com/mastra-ai/mastra/commit/44e6a1769ed96ad489a5cd2cd9afb22d739be16e), [`5efd2d3`](https://github.com/mastra-ai/mastra/commit/5efd2d32d1d1ebe88e6e29332830dbde1068d4eb), [`0a31d4d`](https://github.com/mastra-ai/mastra/commit/0a31d4d07d94ced97d5e06c6e8abc722d50f266a), [`20d88c3`](https://github.com/mastra-ai/mastra/commit/20d88c33385b4cc8b1830eac96bb4c9504efb11e), [`f62d4fe`](https://github.com/mastra-ai/mastra/commit/f62d4fea8a8e9e182248e007cf1d5023e2fd0481)]:
  - @mastra/core@1.87.0-alpha.5
  - @mastra/mcp@2.11.1-alpha.0

## 1.6.0-alpha.1

### Patch Changes

- Updated dependencies [[`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698), [`f19b0cf`](https://github.com/mastra-ai/mastra/commit/f19b0cf20c347921358943bb70c14051493088de), [`18439ea`](https://github.com/mastra-ai/mastra/commit/18439ea68fd5b009119e80af05cabc5ce5004c2b), [`21aee63`](https://github.com/mastra-ai/mastra/commit/21aee631dbb59e843b265706438865928185d500), [`ad3d59f`](https://github.com/mastra-ai/mastra/commit/ad3d59f4a7c3557e3871b047ee48075a84731698)]:
  - @mastra/core@1.87.0-alpha.1
  - @mastra/slack@1.11.0-alpha.0

## 1.6.0-alpha.0

### Minor Changes

- Connect events from a connection that belongs to an end user now carry the connection's `resourceId`, so a handler can call the provider back as that user. `ConnectEventSignals` adds it to the default notification's metadata, so a `target` can route the event to that user's thread: ([#31363](https://github.com/mastra-ai/mastra/pull/31363))

  ```ts
  import { ConnectClient, ConnectEvents } from '@mastra/connect';

  const connect = new ConnectClient();

  for await (const event of new ConnectEvents()) {
    const client = event.resourceId ? connect.withResource(event.resourceId) : connect;
    await client.proxy(event.connectionId, { method: 'GET', path: '/user' });
  }
  ```

  Events from project-wide connections have no `resourceId`.

- Added `ConnectEventSignals`, a signal provider that sends provider webhook events from a project's Connect connections to an agent as notification signals. Choose which providers and event types reach the agent, and which thread each event goes to: ([#31363](https://github.com/mastra-ai/mastra/pull/31363))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { ConnectEventSignals } from '@mastra/connect';

  const signals = new ConnectEventSignals({
    events: { github: ['pull_request.opened'], linear: true },
    target: event => ({ threadId: `${event.provider}:${event.connectionId}`, resourceId: 'team-ops' }),
    notification: event =>
      event.provider === 'github' ? { summary: `PR opened: ${event.payload.pull_request.title}` } : undefined,
    // At most 5 events per connection wake the agent each minute.
    rateLimit: { limit: 5, windowMs: 60_000 },
  });

  const agent = new Agent({ id: 'ops', name: 'Ops', instructions, model, signals: [signals] });
  ```

  Without `events`, every event is sent. A provider with typed payloads only sends the event types Connect has types for, so `target` and `notification` get a typed payload once they check `provider` and `eventType`. Unverified events are dropped unless `includeUnverified` is set, and a redelivered webhook doesn't notify twice.

  `rateLimit` caps how many events of one connection can wake an idle agent in a window, so a burst of webhooks can't start a model run per event. Events past the limit are still stored on the thread, marked `rateLimited` in their metadata, and the agent sees them on its next run. Events whose target never wakes the agent (`ifIdle.behavior` of `persist` or `discard`) don't count.

- Added `ConnectEventWorker`, a Mastra worker that handles provider webhook events on a project's Connect connections. Pass it handlers keyed by provider: a function for all of a provider's events, or an object with a function per event type. Each handler gets the event, the Mastra instance, its logger and a `ConnectClient` for the project: ([#31520](https://github.com/mastra-ai/mastra/pull/31520))

  ```ts
  import { Mastra } from '@mastra/core/mastra';
  import { ConnectEventWorker } from '@mastra/connect';

  const connectEvents = new ConnectEventWorker({
    github: {
      'pull_request.opened': async ({ event, mastra }) => {
        // A run id from the delivery id, so a redelivered webhook doesn't start a second run.
        const run = await mastra.getWorkflow('reviewPullRequest').createRun({
          runId: `github:${event.sourceEventId ?? event.id}`,
          resourceId: event.resourceId,
        });
        if (run.workflowRunStatus === 'pending') {
          await run.startAsync({
            inputData: { repo: event.payload.repository.full_name, number: event.payload.number },
          });
        }
      },
    },
    linear: async ({ event, logger }) => {
      logger.info('Linear event', { eventType: event.eventType });
    },
  });

  export const mastra = new Mastra({ workflows: { reviewPullRequest }, workers: [connectEvents] });
  ```

  The worker only receives the providers and event types it has handlers for. Handlers for event types Connect has types for get typed payloads, and an object of handlers only accepts that provider's event types. When an event's connection belongs to an end user, `connect` is scoped to the event's `resourceId`. Events from different connections are handled concurrently, and one connection's events one at a time, in order. Unverified events are skipped unless `includeUnverified` is set. A failing handler is logged and the worker moves on. Delivery is at least once: the cursor only moves past an event once it and every earlier event have been handled, so handlers should tolerate seeing an event twice.

- Added an Exa toolset with 3 tools. Agents can search the web, optionally with each result's text, highlights, or summary; read the contents of pages by URL; and answer questions with cited sources. ([#31534](https://github.com/mastra-ai/mastra/pull/31534))

  ```typescript
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  export const researchAgent = new Agent({
    id: 'research-agent',
    name: 'Research agent',
    instructions: 'You research questions on the web and cite your sources.',
    model: 'openai/gpt-6-luna',
    tools: tools({ providers: ['exa'] }),
  });
  ```

- Added typed payloads for Connect events, and an `events` filter on `ConnectEvents`. Pick providers and event types, and checking `provider` and `eventType` types the `payload` from the provider's published contract. Payloads are typed for Clerk, ElevenLabs, Fireflies, GitHub, GitLab, HubSpot, incident.io, Jira, Linear, Notion, OpenAI, Outlook, Resend, SendGrid, Slack, Supabase, Telegram, WorkOS and Zendesk: ([#31363](https://github.com/mastra-ai/mastra/pull/31363))

  ```ts
  import { ConnectEvents } from '@mastra/connect';

  for await (const event of new ConnectEvents({ events: { github: ['pull_request.opened'], linear: true } })) {
    if (event.provider === 'github') {
      console.log(event.payload.pull_request.title);
    } else if (event.eventType === 'Issue.create') {
      console.log(event.payload.data.title);
    }
  }
  ```

  A provider with typed payloads only delivers the event types Connect has types for, and only payloads that parsed as JSON, so every event it delivers has a typed payload. Unverified events are dropped unless `includeUnverified` is set. An event with no payload is treated like one that didn't parse. To type another provider's events, extend the `ConnectEventPayloads` interface with `declare module '@mastra/connect'` and list its event types in `events`; `true` delivers all of such a provider's events, untyped. To type more events of a typed provider, extend its map, such as `SlackWebhookPayloads`, the same way, and list the new event type in `events`.

  **Breaking:** `ConnectEvents` now drops unverified events unless `includeUnverified` is set, and drops event types of a typed provider that Connect has no type for unless they are listed in `events`. `ConnectEvent`'s `integrationId` field is renamed to `provider`, and the `ConnectEventIntegration` type to `ConnectEventProvider`:

  ```ts
  // Before
  await handle(event.integrationId, event.eventType, event.payload);

  // After
  await handle(event.provider, event.eventType, event.payload);
  ```

  `ConnectEvent` is now a union of the typed events and `UntypedConnectEvent`, so an interface can no longer extend it. Extend `UntypedConnectEvent` instead.

### Patch Changes

- Updated dependencies [[`0aec008`](https://github.com/mastra-ai/mastra/commit/0aec008954c873153e6037f1d11b26d1a3156d87), [`bd6e62f`](https://github.com/mastra-ai/mastra/commit/bd6e62fe098784b149d7d04948bc66ca68108d0b), [`dc78e49`](https://github.com/mastra-ai/mastra/commit/dc78e49845d7e5bfc2aa826b24e9a104f9428c33), [`9a6be2d`](https://github.com/mastra-ai/mastra/commit/9a6be2d940906b37b573bbf14fdd6ee7633e4c5e), [`7e1eab0`](https://github.com/mastra-ai/mastra/commit/7e1eab088a61f88cd7875bf50118ff3223b5efd7), [`c2b28d4`](https://github.com/mastra-ai/mastra/commit/c2b28d49a7ba6e0339b694e22607869f75b1dd04), [`a5b8a78`](https://github.com/mastra-ai/mastra/commit/a5b8a782708b1bbb1c5b132a2f8de8c0b0145415), [`4fb02e4`](https://github.com/mastra-ai/mastra/commit/4fb02e4f6205d7ee6f1335279ac09841d2482d13), [`d6f54c1`](https://github.com/mastra-ai/mastra/commit/d6f54c1a148edc2d605b3a4c9194d30a85929320), [`a5b8a78`](https://github.com/mastra-ai/mastra/commit/a5b8a782708b1bbb1c5b132a2f8de8c0b0145415), [`2fa9b3e`](https://github.com/mastra-ai/mastra/commit/2fa9b3e0396ccadc359eb562c32588d7dfad88b4), [`b15af8b`](https://github.com/mastra-ai/mastra/commit/b15af8be275465422d016ebba2882ee5252a69e2), [`ab3f19d`](https://github.com/mastra-ai/mastra/commit/ab3f19dad1e65ad176c97e71ffacad5d5b5fd773), [`17cfd26`](https://github.com/mastra-ai/mastra/commit/17cfd2613995be04e9f3ab8a1b91d4d0a26ae800), [`04b03dd`](https://github.com/mastra-ai/mastra/commit/04b03dd6a50a60cc900f255485f8993ade206a35), [`2d35c78`](https://github.com/mastra-ai/mastra/commit/2d35c78da97db7d3ce5570882cac441a51f4386a), [`b6df61e`](https://github.com/mastra-ai/mastra/commit/b6df61eec51f6352696c7eca45beadf00f794230), [`0e27198`](https://github.com/mastra-ai/mastra/commit/0e27198791549ae6a4d4e64e24ba8c2b56afde46), [`ad02b1c`](https://github.com/mastra-ai/mastra/commit/ad02b1c61743b71d32728947a2d7c0ab1700d1b5), [`127897c`](https://github.com/mastra-ai/mastra/commit/127897c8573c62cdedad921b4ad33138b25f181c), [`da66164`](https://github.com/mastra-ai/mastra/commit/da66164f2827ee6cee59d1691a2c78e58601cf2f), [`3a325bb`](https://github.com/mastra-ai/mastra/commit/3a325bb29be1bf6f64dd06b3c129a64a2b706069), [`178e12f`](https://github.com/mastra-ai/mastra/commit/178e12fbeabbe096418e63a9eab4a1153cc61d89), [`9de2483`](https://github.com/mastra-ai/mastra/commit/9de24839be8a44477b56c61a9878282781b12c84), [`cbcf337`](https://github.com/mastra-ai/mastra/commit/cbcf337aabfc0a0f8ea9387d5b06bd893021ff6f), [`9100eb8`](https://github.com/mastra-ai/mastra/commit/9100eb8a78c79046d0001541734fc769254f7119), [`3f526af`](https://github.com/mastra-ai/mastra/commit/3f526aff4a2d59f1dc4bb778e7181cdedd954ec0), [`cbcf337`](https://github.com/mastra-ai/mastra/commit/cbcf337aabfc0a0f8ea9387d5b06bd893021ff6f), [`4af262e`](https://github.com/mastra-ai/mastra/commit/4af262e9c0c47e414cfe0cbc9e0c61275a7441bc), [`d66b3f1`](https://github.com/mastra-ai/mastra/commit/d66b3f151be25128500d1d1acd1d9701b191b623)]:
  - @mastra/core@1.87.0-alpha.0

## 1.5.0

### Minor Changes

- Added a Confluence toolset with 36 tools. Agents can read and search spaces, create, update, and delete pages and blog posts, manage page properties, footer comments, and inline comments, and read attachments and labeled content. ([#31197](https://github.com/mastra-ai/mastra/pull/31197))

  Connect a Confluence account to your project first (`mastra connect add confluence`). When running locally, set `MASTRA_PLATFORM_ACCESS_TOKEN` and `MASTRA_PROJECT_ID` in the app's environment so `tools()` can find the connection. Then add the tools to an agent:

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const wikiAgent = new Agent({
    id: 'wiki-agent',
    name: 'Wiki agent',
    instructions: 'Use the connected Confluence tools to find and update team documentation.',
    model: 'openai/gpt-6.1-sol',
    tools: tools({ providers: ['confluence'] }),
  });
  ```

  Tools work against the Confluence site chosen when the account was connected, including `confluence_search_content`.

- Added an ElevenLabs toolset with 35 tools. Agents can turn text into speech, transcribe audio or video (from base64 audio or a URL), clone voices, compose music from a prompt or an editable composition plan, manage conversational AI agents, voices and voice settings, and pronunciation dictionaries, and read and delete history items, dubbing projects, conversations, and knowledge-base documents. ([#30843](https://github.com/mastra-ai/mastra/pull/30843))

  `elevenlabs_text_to_speech` and `elevenlabs_compose_music` return the audio base64-encoded to your code, while the model only sees a short summary, so audio bytes never fill its context. `elevenlabs_get_user` never returns the account's API key, even though ElevenLabs includes it in the response.

  Voice cloning copies a real person's voice, so require approval for it:

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const elevenlabsAgent = new Agent({
    id: 'elevenlabs-agent',
    name: 'ElevenLabs agent',
    instructions: 'Use the connected ElevenLabs tools to narrate messages, transcribe recordings, and score videos.',
    model: 'openai/gpt-5.6',
    tools: tools({ providers: ['elevenlabs'], requireApproval: ['elevenlabs_clone_voice'] }),
  });
  ```

- Added `ConnectEvents`, a single class for receiving a project's provider events. It takes the client configuration and where to start in one options object, and you iterate it directly: ([#31222](https://github.com/mastra-ai/mastra/pull/31222))

  ```ts
  import { ConnectEvents } from '@mastra/connect';

  const events = new ConnectEvents({
    cursorStore: { load: () => db.get('events-cursor'), save: cursor => db.set('events-cursor', cursor) },
    onGap: () => resyncFromProviders(),
  });

  for await (const event of events) {
    await handle(event.integrationId, event.eventType, event.payload);
  }
  ```

  **Breaking (prerelease only):** `EventsClient`, `EventSubscription`, `connectEvents()`, `ConnectClient.events`, the `eventsUrl` option on `ConnectClient`, and the `EventsClientOptions`, `SubscribeOptions` and `TopicEvent` types are no longer exported. Pass `eventsUrl` to `ConnectEvents` instead.

- Added a Figma toolset with 29 tools. Agents can read files, nodes, versions, and the components, component sets, and styles a file or team publishes; render nodes as images; post, react to, and delete comments; link nodes to dev resources; and read and update variables (variables need a Figma Enterprise organization). ([#31301](https://github.com/mastra-ai/mastra/pull/31301))

  Connect a Figma account to your project first (`mastra connect add figma`). When running locally, set `MASTRA_PLATFORM_ACCESS_TOKEN` and `MASTRA_PROJECT_ID` in the app's environment so `tools()` can find the connection. Then add the tools to an agent:

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const designAgent = new Agent({
    id: 'design-agent',
    name: 'Design agent',
    instructions: 'Use the connected Figma tools to review designs and answer questions about them.',
    model: 'openai/gpt-6.1-sol',
    tools: tools({ providers: ['figma'] }),
  });
  ```

  Node ids work in either form: `91:1`, or the `91-1` form from a Figma URL's `node-id` parameter. Figma's API has no team-wide file or project listing for public apps, so give the agent a file key (from the file's URL); the team library tools take a team id.

- Added support for self-hosted GitLab. Connections on the platform's **GitLab (self-hosted)** integration (`gitlab-self-hosted`), which connect a self-managed instance with an access token and its hostname, now get the same `gitlab_*` tools as gitlab.com connections. Calls go to the instance the connection was made for. ([#30954](https://github.com/mastra-ai/mastra/pull/30954))

  Configure both kinds under `providers.gitlab`. With both a gitlab.com and a self-hosted connection, the agent picks one per call through `gitlab__list_connections` and `connection_name`, or you pin one:

  ```ts
  const connectTools = tools({
    providers: { gitlab: { connectionId: process.env.SELF_HOSTED_GITLAB_CONNECTION_ID } },
  });
  ```

  Options keyed by `gitlab-self-hosted` are rejected with a message pointing at `providers.gitlab`.

- Added a GitLab toolset with 44 tools. Agents can manage projects, groups, issues, merge requests, branches, files, commits, and releases, create and cancel pipelines, and retry jobs. ([#30842](https://github.com/mastra-ai/mastra/pull/30842))

  Connect a GitLab account to your project first (`mastra connect add gitlab`). When running locally, set `MASTRA_PLATFORM_ACCESS_TOKEN` and `MASTRA_PROJECT_ID` in the app's environment so `tools()` can find the connection. Then add the tools to an agent:

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const gitlabAgent = new Agent({
    id: 'gitlab-agent',
    name: 'GitLab agent',
    instructions: 'Use the connected GitLab tools to triage issues and review merge requests.',
    model: 'openai/gpt-5.6',
    tools: tools({ providers: ['gitlab'] }),
  });
  ```

  Project and group paths work raw (`team/app`) or URL-encoded (`team%2Fapp`). Branch names, file paths, and tag names are sent as given, so `release%2Fnext` and `release/next` stay distinct. Project results never include the project's runner registration token.

  Tools refuse ambiguous or no-op input before calling GitLab: an update with nothing to change, a commit action missing the field it needs, a release with duplicate asset links, or a merge request update naming the milestone both by id and by title.

- Added a SendGrid toolset with 53 tools. Agents can send email, and manage marketing contacts, lists, segments, custom fields, dynamic templates and template versions, sender identities, and global and group suppressions, and read and clear blocks, bounces, invalid emails, and spam reports. ([#30844](https://github.com/mastra-ai/mastra/pull/30844))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const sendgridAgent = new Agent({
    id: 'sendgrid-agent',
    name: 'SendGrid agent',
    instructions: 'Use the connected SendGrid tools to manage contacts, lists, and templates.',
    model: 'openai/gpt-5.6',
    tools: tools({ providers: ['sendgrid'] }),
  });
  ```

- Added a Zendesk toolset with 36 tools. Agents can create, update, search, and delete tickets and add public replies or internal notes, manage users and organizations, read groups, ticket fields, ticket forms, views, and macros, and write Help Center content: categories, sections, and articles, including editing an article's text per language and archiving it. ([#31199](https://github.com/mastra-ai/mastra/pull/31199))

  Connect a Zendesk account to your project first (`mastra connect add zendesk`). When running locally, set `MASTRA_PLATFORM_ACCESS_TOKEN` and `MASTRA_PROJECT_ID` in the app's environment so `tools()` can find the connection. Then add the tools to an agent:

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const supportAgent = new Agent({
    id: 'support-agent',
    name: 'Support agent',
    instructions: 'Use the connected Zendesk tools to triage tickets and keep Help Center articles current.',
    model: 'openai/gpt-6.1-sol',
    tools: tools({ providers: ['zendesk'] }),
  });
  ```

  `zendesk_delete_section` and `zendesk_delete_category` also delete every article inside them, so consider asking for approval before they run:

  ```ts
  tools({
    providers: ['zendesk'],
    requireApproval: ['zendesk_delete_section', 'zendesk_delete_category'],
  });
  ```

  New articles don't email section subscribers unless `notify_subscribers` is set.

- Added `ConnectClient` and `EventsClient` so your code can manage Mastra platform connections and react to provider events without polling. ([#30320](https://github.com/mastra-ai/mastra/pull/30320))

  **ConnectClient** lists the connections linked to your project, reads credentials, calls providers through the platform proxy, and starts connect and reconnect sessions. Every call has a 15-second timeout by default. Errors now say whether the platform or the provider answered (`source`), carry the platform's problem type (`problemCode`), and include `retryAfterMs` for 429 and 503 responses.

  ```typescript
  import { ConnectClient } from '@mastra/connect';

  const connect = new ConnectClient();
  const [jira] = await connect.listConnections({ providerKeys: ['jira'] });
  const issue = await connect.proxy(jira.id, { method: 'GET', path: '/rest/api/3/issue/ENG-1' });
  ```

  **EventsClient** streams a project's topics from the platform events service. `connectEvents()` delivers the webhooks your connections receive and reconnects on its own. Pass a `cursorStore` and it saves each event you finish handling, so a restart picks up where it stopped; `onGap` tells you when events were trimmed and you should resync.

  ```typescript
  const events = connect.events.connectEvents({
    cursorStore: { load: () => db.get('cursor'), save: cursor => db.set('cursor', cursor) },
    onGap: () => resync(),
  });

  for await (const event of events) {
    await handle(event.integrationId, event.eventType, event.payload);
  }
  ```

  Error messages from the platform and from the connection proxy no longer include your platform access token when the server echoes it back.

### Patch Changes

- Fixed `anthropic_cancel_message_batch` failing after a successful cancel. Anthropic returns `null` for a batch's end time, archive time, and results URL until they exist, and the tool rejected those nulls even though the batch was cancelled. It now leaves those fields out of the result, as the other batch tools already do. ([#31180](https://github.com/mastra-ai/mastra/pull/31180))

- Fixed Jira and Confluence tools using an Atlassian site they looked up earlier after you chose a different site in the connection's metadata. A `cloudId` set on the connection now takes precedence over a site a tool discovered on its own, so the next call goes to the site you chose. ([#31197](https://github.com/mastra-ai/mastra/pull/31197))

- Raised the `@mastra/core` peer range to `>=1.86.0-0 <2.0.0-0`, matching `@mastra/slack`, which now needs the channel tool helpers added in that core release. ([#31220](https://github.com/mastra-ai/mastra/pull/31220))

- Fixed the Google Analytics `run_pivot_report` tool so it accepts a property as `properties/123456789` as well as `123456789`, like `run_report` and `batch_run_reports`. Passing the prefixed form sent the request to the wrong URL and Google answered 404. ([#31194](https://github.com/mastra-ai/mastra/pull/31194))

- Connect sessions now include `apiBaseUrl`, the Nango host the platform issued the session for. `POST /connect/:provider/sessions` returns it so browsers can reach a self-hosted Nango; it is `null` when the platform does not report one. ([#31187](https://github.com/mastra-ai/mastra/pull/31187))

- Stopped publishing JavaScript source maps (`.js.map` and `.cjs.map` files) and their `//# sourceMappingURL=` comments. They made up more than half of the installed size of some packages and pointed at `src/*.ts` files that are not included in the package. ([#31176](https://github.com/mastra-ai/mastra/pull/31176))

- Stopped publishing TypeScript declaration map files (`.d.ts.map`). They pointed at source files that are not included in the package, so they could not be used after install. Installs are smaller (about 1,050 fewer files and 2 MB less for `@mastra/core`), and go to definition and type checking work exactly as before. ([#31173](https://github.com/mastra-ai/mastra/pull/31173))

- Updated dependencies [[`8bc3a19`](https://github.com/mastra-ai/mastra/commit/8bc3a19a73e6e683a29d8c8cf8ab1f0bf4343a26), [`d250e06`](https://github.com/mastra-ai/mastra/commit/d250e06d7c63b02aa0e5b7c61e1e54e07dcad13b), [`9315b28`](https://github.com/mastra-ai/mastra/commit/9315b2895a617947513be1f96d8964037b505f38), [`004f350`](https://github.com/mastra-ai/mastra/commit/004f35031e7419a16263f8641d43c9cd19275ae0), [`90d9424`](https://github.com/mastra-ai/mastra/commit/90d9424563cf6bf8204b2633da54039dc1d73c3a), [`81ed17c`](https://github.com/mastra-ai/mastra/commit/81ed17ce35e20d03485ca427df44bddab9d9c0cd), [`0b89469`](https://github.com/mastra-ai/mastra/commit/0b89469a5e4061b352b0408d2339966e8e38ffb8), [`432e9be`](https://github.com/mastra-ai/mastra/commit/432e9bee6a30750e092c972a28e2f40027c6d7c5), [`16c6902`](https://github.com/mastra-ai/mastra/commit/16c6902f8b971c4950fea55e13a8038022bde8bb), [`40e2880`](https://github.com/mastra-ai/mastra/commit/40e288024e8f7a1cda436ff37ae94d52cc597b13), [`fac783c`](https://github.com/mastra-ai/mastra/commit/fac783cfa8b3109b21acc970ea2015f826523993), [`a331da2`](https://github.com/mastra-ai/mastra/commit/a331da2b2354aa6fedc01651c39545fb7db82ebc), [`f030844`](https://github.com/mastra-ai/mastra/commit/f03084426faf5d65c78ab391b74c3773ac173b0c), [`7c0c1cd`](https://github.com/mastra-ai/mastra/commit/7c0c1cdc9ed1211b3705554bf205a30ef05b0796), [`8b945c5`](https://github.com/mastra-ai/mastra/commit/8b945c5d5f308d49684e89fd8262ecf37e2d198e), [`9e4a5e8`](https://github.com/mastra-ai/mastra/commit/9e4a5e8bbf3f76f84fa7c1fad8acbab6692c704c), [`8bbaab6`](https://github.com/mastra-ai/mastra/commit/8bbaab64784fac9426f5b2bd0e35f1bd6ae4640a), [`21a82af`](https://github.com/mastra-ai/mastra/commit/21a82af6e1c08daaa3c2700c98ac95a96e66399e), [`19f6a57`](https://github.com/mastra-ai/mastra/commit/19f6a57b3adbacdf104d99197ddf5d4491fe7e0c), [`70947c4`](https://github.com/mastra-ai/mastra/commit/70947c4a6eaf470823a62fdd603e44a47ed000c7), [`1219d8a`](https://github.com/mastra-ai/mastra/commit/1219d8a6b41b8f9fcf6e4bcfac42df71b3650963), [`5da059e`](https://github.com/mastra-ai/mastra/commit/5da059edbb8b9ec2ede0f3e9ca2227f87c650841), [`9c4da82`](https://github.com/mastra-ai/mastra/commit/9c4da8282cf9f163691df5c15eed2c89d48534f9), [`f35fac5`](https://github.com/mastra-ai/mastra/commit/f35fac5b216214a6fc6407558f94fc2f4cbcc610), [`1ecb70b`](https://github.com/mastra-ai/mastra/commit/1ecb70b19d147189deab144108cd2fcc97b1dec8), [`0458fdc`](https://github.com/mastra-ai/mastra/commit/0458fdc0c19abc0359746247cb55b71dd4afaf6e), [`5972780`](https://github.com/mastra-ai/mastra/commit/59727806f9f8dbbaecb31c38875106f4b93aec12), [`d5546d6`](https://github.com/mastra-ai/mastra/commit/d5546d686498ddb3981f4e1e05c322eba9777e07), [`6b862fb`](https://github.com/mastra-ai/mastra/commit/6b862fbb9513200c8607c35c1d2894ac75d3b6c8), [`62a09d4`](https://github.com/mastra-ai/mastra/commit/62a09d45eb44fcccd544c904b709e161f2289c54), [`40e2880`](https://github.com/mastra-ai/mastra/commit/40e288024e8f7a1cda436ff37ae94d52cc597b13), [`a2ae8a2`](https://github.com/mastra-ai/mastra/commit/a2ae8a26a4928724afc7fccbe4a26e8c75c157b2), [`3b11b67`](https://github.com/mastra-ai/mastra/commit/3b11b677ee2c1755c7a6ab2691cb3ac7269cde84), [`16428c7`](https://github.com/mastra-ai/mastra/commit/16428c7ad01ac22cd76a09a6721566d31202b41b), [`400664e`](https://github.com/mastra-ai/mastra/commit/400664ef60612a6667e7e1017c147fd71310b422), [`b758985`](https://github.com/mastra-ai/mastra/commit/b7589855bc3463bf57e6a79f0945d1bfe3135a0d), [`79a30b6`](https://github.com/mastra-ai/mastra/commit/79a30b6d5c758bf46f0633059eded42bffbeb443), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`3baa66d`](https://github.com/mastra-ai/mastra/commit/3baa66dfc785c222bb727a6da6012a0f28480b4a), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`fa2ea6d`](https://github.com/mastra-ai/mastra/commit/fa2ea6dfb5c13a5f9b4bdc99f332959f7b0f4209), [`4b5c347`](https://github.com/mastra-ai/mastra/commit/4b5c347734329ff434d7cdcb6408c23dfe046540), [`b8af9e3`](https://github.com/mastra-ai/mastra/commit/b8af9e313eb446fadb24454dc18fa19aa08a8cea), [`7388601`](https://github.com/mastra-ai/mastra/commit/73886018497772a47154f67ce512081d8f3e9818), [`bff16da`](https://github.com/mastra-ai/mastra/commit/bff16dab4cea3236a9ef50b53286065d5a8d31cf), [`0280c14`](https://github.com/mastra-ai/mastra/commit/0280c141dae50809cfc7f6bd7e27d1f65432121c), [`c28f67d`](https://github.com/mastra-ai/mastra/commit/c28f67d81eede65d220ff742f2f56804603c6674), [`389f3cd`](https://github.com/mastra-ai/mastra/commit/389f3cdf5c8117a674c0ca14363a4f19f4abb769), [`537db2e`](https://github.com/mastra-ai/mastra/commit/537db2eb061006191283d0473a85472b87d201b3), [`827b54a`](https://github.com/mastra-ai/mastra/commit/827b54a6b566665bd283b88920436f59718e054a), [`ad5059e`](https://github.com/mastra-ai/mastra/commit/ad5059e90c201279628a799f1434a8fe35140b55), [`45b8470`](https://github.com/mastra-ai/mastra/commit/45b847050897411092b1c665cdbcbb59e2bec485), [`6795e22`](https://github.com/mastra-ai/mastra/commit/6795e22a64852f6ae67d3d518e18308a27ca8572), [`dc2df74`](https://github.com/mastra-ai/mastra/commit/dc2df747b7274f8b96e132c3b121ec2707d5a895), [`fcf9c18`](https://github.com/mastra-ai/mastra/commit/fcf9c1897ad3eac3ceb66e43b97e60812712866a), [`464299b`](https://github.com/mastra-ai/mastra/commit/464299bcacd7c94203af3345bcbcd1614b207e38), [`0f098fe`](https://github.com/mastra-ai/mastra/commit/0f098fe2425bc467ff9a800c41433efe90c44e58), [`8a0acd5`](https://github.com/mastra-ai/mastra/commit/8a0acd5ab9367a48d100b9c53eeb62362e6ddb72), [`389851e`](https://github.com/mastra-ai/mastra/commit/389851ef0380c222b6223148b8c070a6919b7a8e), [`9c4810b`](https://github.com/mastra-ai/mastra/commit/9c4810b48652bee44663452f136df5e9d9247d40), [`45320c3`](https://github.com/mastra-ai/mastra/commit/45320c334035c969dcef98a91de6ad2a6610c8c0), [`40e2880`](https://github.com/mastra-ai/mastra/commit/40e288024e8f7a1cda436ff37ae94d52cc597b13), [`fe0b7e0`](https://github.com/mastra-ai/mastra/commit/fe0b7e081ca4edee13d330da5b2749086f105154), [`f2c23af`](https://github.com/mastra-ai/mastra/commit/f2c23af7f751a3e195d7bd52bd0377edb5f9072b), [`2f04296`](https://github.com/mastra-ai/mastra/commit/2f04296f9b815fde8395a32ddbabd214fdf2f914), [`692ca19`](https://github.com/mastra-ai/mastra/commit/692ca19a7943d24a8607de8414176a690362f3c8), [`bc2dcc7`](https://github.com/mastra-ai/mastra/commit/bc2dcc78b75b4467d95afaf2b7369c54880d207a), [`50e318b`](https://github.com/mastra-ai/mastra/commit/50e318bd77cc72ac0a148c900bb48b8f0b759b75), [`16c44e8`](https://github.com/mastra-ai/mastra/commit/16c44e81c52768f4a82b6a400971361d84f1deb7), [`b008c95`](https://github.com/mastra-ai/mastra/commit/b008c95fa93c5a73ae08c4f86e99d7bd55bf3e78), [`d1f0a92`](https://github.com/mastra-ai/mastra/commit/d1f0a92ca41e1b725ed296abeb540908d09b5c64), [`4c71c2e`](https://github.com/mastra-ai/mastra/commit/4c71c2e776563852ef2301d674a1b8c70f511039), [`182a01f`](https://github.com/mastra-ai/mastra/commit/182a01f0d684de865c42cb9a1c0cdd61d9009d12), [`bc2dcc7`](https://github.com/mastra-ai/mastra/commit/bc2dcc78b75b4467d95afaf2b7369c54880d207a), [`3fe2318`](https://github.com/mastra-ai/mastra/commit/3fe2318cba624a0e48cff0ec5c8503bfa0a4804b), [`8fab5e2`](https://github.com/mastra-ai/mastra/commit/8fab5e2fda43beca4be00e43d4f231cdd87fd7fd), [`679bf03`](https://github.com/mastra-ai/mastra/commit/679bf037e8db50357c183b8655114d3238d92018), [`6507fdc`](https://github.com/mastra-ai/mastra/commit/6507fdc6343363bc33eef8e30e83f50c50fc90ab), [`3fe2318`](https://github.com/mastra-ai/mastra/commit/3fe2318cba624a0e48cff0ec5c8503bfa0a4804b), [`f77bcb1`](https://github.com/mastra-ai/mastra/commit/f77bcb1a5bcdfebda3df4b4adec8e6ac5f5f4e18), [`89fb271`](https://github.com/mastra-ai/mastra/commit/89fb27175fd7036b8600241da8a6d288a7f2bae4), [`4e0b782`](https://github.com/mastra-ai/mastra/commit/4e0b7820880774ed87c151d6575ba13820035773), [`a6a5b78`](https://github.com/mastra-ai/mastra/commit/a6a5b7808581c6e7dc086a165580b23138d5e441), [`4aeb6ce`](https://github.com/mastra-ai/mastra/commit/4aeb6ce414105e45b1c36d174258f9165738ecef), [`8a0acd5`](https://github.com/mastra-ai/mastra/commit/8a0acd5ab9367a48d100b9c53eeb62362e6ddb72), [`0d8280d`](https://github.com/mastra-ai/mastra/commit/0d8280ddd778487b89bd2504ced24e3586e7711f), [`e3ed577`](https://github.com/mastra-ai/mastra/commit/e3ed57715f9668d9da55e7636ebefa10b141ebc4), [`55a2249`](https://github.com/mastra-ai/mastra/commit/55a2249be2f5505e3022856d477628e6ca2fd9a9)]:
  - @mastra/core@1.86.0
  - @mastra/discord@1.3.5
  - @mastra/mcp@2.11.0
  - @mastra/slack@1.10.0
  - @mastra/teams@0.1.6
  - @mastra/telegram@0.2.6

## 1.5.0-alpha.4

### Minor Changes

- Added a Figma toolset with 29 tools. Agents can read files, nodes, versions, and the components, component sets, and styles a file or team publishes; render nodes as images; post, react to, and delete comments; link nodes to dev resources; and read and update variables (variables need a Figma Enterprise organization). ([#31301](https://github.com/mastra-ai/mastra/pull/31301))

  Connect a Figma account to your project first (`mastra connect add figma`). When running locally, set `MASTRA_PLATFORM_ACCESS_TOKEN` and `MASTRA_PROJECT_ID` in the app's environment so `tools()` can find the connection. Then add the tools to an agent:

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const designAgent = new Agent({
    id: 'design-agent',
    name: 'Design agent',
    instructions: 'Use the connected Figma tools to review designs and answer questions about them.',
    model: 'openai/gpt-6.1-sol',
    tools: tools({ providers: ['figma'] }),
  });
  ```

  Node ids work in either form: `91:1`, or the `91-1` form from a Figma URL's `node-id` parameter. Figma's API has no team-wide file or project listing for public apps, so give the agent a file key (from the file's URL); the team library tools take a team id.

### Patch Changes

- Updated dependencies [[`0b89469`](https://github.com/mastra-ai/mastra/commit/0b89469a5e4061b352b0408d2339966e8e38ffb8), [`fac783c`](https://github.com/mastra-ai/mastra/commit/fac783cfa8b3109b21acc970ea2015f826523993), [`a331da2`](https://github.com/mastra-ai/mastra/commit/a331da2b2354aa6fedc01651c39545fb7db82ebc), [`70947c4`](https://github.com/mastra-ai/mastra/commit/70947c4a6eaf470823a62fdd603e44a47ed000c7), [`5da059e`](https://github.com/mastra-ai/mastra/commit/5da059edbb8b9ec2ede0f3e9ca2227f87c650841), [`1ecb70b`](https://github.com/mastra-ai/mastra/commit/1ecb70b19d147189deab144108cd2fcc97b1dec8), [`6b862fb`](https://github.com/mastra-ai/mastra/commit/6b862fbb9513200c8607c35c1d2894ac75d3b6c8), [`a2ae8a2`](https://github.com/mastra-ai/mastra/commit/a2ae8a26a4928724afc7fccbe4a26e8c75c157b2), [`b758985`](https://github.com/mastra-ai/mastra/commit/b7589855bc3463bf57e6a79f0945d1bfe3135a0d), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`7fd3ce8`](https://github.com/mastra-ai/mastra/commit/7fd3ce86639e6e02a2c284c5715eed5db1a04f64), [`bff16da`](https://github.com/mastra-ai/mastra/commit/bff16dab4cea3236a9ef50b53286065d5a8d31cf), [`389f3cd`](https://github.com/mastra-ai/mastra/commit/389f3cdf5c8117a674c0ca14363a4f19f4abb769), [`537db2e`](https://github.com/mastra-ai/mastra/commit/537db2eb061006191283d0473a85472b87d201b3), [`827b54a`](https://github.com/mastra-ai/mastra/commit/827b54a6b566665bd283b88920436f59718e054a), [`dc2df74`](https://github.com/mastra-ai/mastra/commit/dc2df747b7274f8b96e132c3b121ec2707d5a895), [`fcf9c18`](https://github.com/mastra-ai/mastra/commit/fcf9c1897ad3eac3ceb66e43b97e60812712866a), [`464299b`](https://github.com/mastra-ai/mastra/commit/464299bcacd7c94203af3345bcbcd1614b207e38), [`fe0b7e0`](https://github.com/mastra-ai/mastra/commit/fe0b7e081ca4edee13d330da5b2749086f105154), [`16c44e8`](https://github.com/mastra-ai/mastra/commit/16c44e81c52768f4a82b6a400971361d84f1deb7)]:
  - @mastra/core@1.86.0-alpha.9

## 1.5.0-alpha.3

### Minor Changes

- Added a Confluence toolset with 36 tools. Agents can read and search spaces, create, update, and delete pages and blog posts, manage page properties, footer comments, and inline comments, and read attachments and labeled content. ([#31197](https://github.com/mastra-ai/mastra/pull/31197))

  Connect a Confluence account to your project first (`mastra connect add confluence`). When running locally, set `MASTRA_PLATFORM_ACCESS_TOKEN` and `MASTRA_PROJECT_ID` in the app's environment so `tools()` can find the connection. Then add the tools to an agent:

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const wikiAgent = new Agent({
    id: 'wiki-agent',
    name: 'Wiki agent',
    instructions: 'Use the connected Confluence tools to find and update team documentation.',
    model: 'openai/gpt-6.1-sol',
    tools: tools({ providers: ['confluence'] }),
  });
  ```

  Tools work against the Confluence site chosen when the account was connected, including `confluence_search_content`.

- Added a Zendesk toolset with 36 tools. Agents can create, update, search, and delete tickets and add public replies or internal notes, manage users and organizations, read groups, ticket fields, ticket forms, views, and macros, and write Help Center content: categories, sections, and articles, including editing an article's text per language and archiving it. ([#31199](https://github.com/mastra-ai/mastra/pull/31199))

  Connect a Zendesk account to your project first (`mastra connect add zendesk`). When running locally, set `MASTRA_PLATFORM_ACCESS_TOKEN` and `MASTRA_PROJECT_ID` in the app's environment so `tools()` can find the connection. Then add the tools to an agent:

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const supportAgent = new Agent({
    id: 'support-agent',
    name: 'Support agent',
    instructions: 'Use the connected Zendesk tools to triage tickets and keep Help Center articles current.',
    model: 'openai/gpt-6.1-sol',
    tools: tools({ providers: ['zendesk'] }),
  });
  ```

  `zendesk_delete_section` and `zendesk_delete_category` also delete every article inside them, so consider asking for approval before they run:

  ```ts
  tools({
    providers: ['zendesk'],
    requireApproval: ['zendesk_delete_section', 'zendesk_delete_category'],
  });
  ```

  New articles don't email section subscribers unless `notify_subscribers` is set.

### Patch Changes

- Fixed Jira and Confluence tools using an Atlassian site they looked up earlier after you chose a different site in the connection's metadata. A `cloudId` set on the connection now takes precedence over a site a tool discovered on its own, so the next call goes to the site you chose. ([#31197](https://github.com/mastra-ai/mastra/pull/31197))

- Updated dependencies [[`90d9424`](https://github.com/mastra-ai/mastra/commit/90d9424563cf6bf8204b2633da54039dc1d73c3a), [`81ed17c`](https://github.com/mastra-ai/mastra/commit/81ed17ce35e20d03485ca427df44bddab9d9c0cd), [`8b945c5`](https://github.com/mastra-ai/mastra/commit/8b945c5d5f308d49684e89fd8262ecf37e2d198e), [`9e4a5e8`](https://github.com/mastra-ai/mastra/commit/9e4a5e8bbf3f76f84fa7c1fad8acbab6692c704c), [`19f6a57`](https://github.com/mastra-ai/mastra/commit/19f6a57b3adbacdf104d99197ddf5d4491fe7e0c), [`1219d8a`](https://github.com/mastra-ai/mastra/commit/1219d8a6b41b8f9fcf6e4bcfac42df71b3650963), [`62a09d4`](https://github.com/mastra-ai/mastra/commit/62a09d45eb44fcccd544c904b709e161f2289c54), [`400664e`](https://github.com/mastra-ai/mastra/commit/400664ef60612a6667e7e1017c147fd71310b422), [`6795e22`](https://github.com/mastra-ai/mastra/commit/6795e22a64852f6ae67d3d518e18308a27ca8572), [`692ca19`](https://github.com/mastra-ai/mastra/commit/692ca19a7943d24a8607de8414176a690362f3c8)]:
  - @mastra/core@1.86.0-alpha.8

## 1.5.0-alpha.2

### Minor Changes

- Added `ConnectEvents`, a single class for receiving a project's provider events. It takes the client configuration and where to start in one options object, and you iterate it directly: ([#31222](https://github.com/mastra-ai/mastra/pull/31222))

  ```ts
  import { ConnectEvents } from '@mastra/connect';

  const events = new ConnectEvents({
    cursorStore: { load: () => db.get('events-cursor'), save: cursor => db.set('events-cursor', cursor) },
    onGap: () => resyncFromProviders(),
  });

  for await (const event of events) {
    await handle(event.integrationId, event.eventType, event.payload);
  }
  ```

  **Breaking (prerelease only):** `EventsClient`, `EventSubscription`, `connectEvents()`, `ConnectClient.events`, the `eventsUrl` option on `ConnectClient`, and the `EventsClientOptions`, `SubscribeOptions` and `TopicEvent` types are no longer exported. Pass `eventsUrl` to `ConnectEvents` instead.

- Added support for self-hosted GitLab. Connections on the platform's **GitLab (self-hosted)** integration (`gitlab-self-hosted`), which connect a self-managed instance with an access token and its hostname, now get the same `gitlab_*` tools as gitlab.com connections. Calls go to the instance the connection was made for. ([#30954](https://github.com/mastra-ai/mastra/pull/30954))

  Configure both kinds under `providers.gitlab`. With both a gitlab.com and a self-hosted connection, the agent picks one per call through `gitlab__list_connections` and `connection_name`, or you pin one:

  ```ts
  const connectTools = tools({
    providers: { gitlab: { connectionId: process.env.SELF_HOSTED_GITLAB_CONNECTION_ID } },
  });
  ```

  Options keyed by `gitlab-self-hosted` are rejected with a message pointing at `providers.gitlab`.

### Patch Changes

- Raised the `@mastra/core` peer range to `>=1.86.0-0 <2.0.0-0`, matching `@mastra/slack`, which now needs the channel tool helpers added in that core release. ([#31220](https://github.com/mastra-ai/mastra/pull/31220))

- Fixed the Google Analytics `run_pivot_report` tool so it accepts a property as `properties/123456789` as well as `123456789`, like `run_report` and `batch_run_reports`. Passing the prefixed form sent the request to the wrong URL and Google answered 404. ([#31194](https://github.com/mastra-ai/mastra/pull/31194))

- Connect sessions now include `apiBaseUrl`, the Nango host the platform issued the session for. `POST /connect/:provider/sessions` returns it so browsers can reach a self-hosted Nango; it is `null` when the platform does not report one. ([#31187](https://github.com/mastra-ai/mastra/pull/31187))

- Updated dependencies [[`432e9be`](https://github.com/mastra-ai/mastra/commit/432e9bee6a30750e092c972a28e2f40027c6d7c5), [`f030844`](https://github.com/mastra-ai/mastra/commit/f03084426faf5d65c78ab391b74c3773ac173b0c), [`c28f67d`](https://github.com/mastra-ai/mastra/commit/c28f67d81eede65d220ff742f2f56804603c6674), [`bc2dcc7`](https://github.com/mastra-ai/mastra/commit/bc2dcc78b75b4467d95afaf2b7369c54880d207a), [`bc2dcc7`](https://github.com/mastra-ai/mastra/commit/bc2dcc78b75b4467d95afaf2b7369c54880d207a), [`0d8280d`](https://github.com/mastra-ai/mastra/commit/0d8280ddd778487b89bd2504ced24e3586e7711f)]:
  - @mastra/core@1.86.0-alpha.7
  - @mastra/slack@1.10.0-alpha.1

## 1.5.0-alpha.1

### Minor Changes

- Added a SendGrid toolset with 53 tools. Agents can send email, and manage marketing contacts, lists, segments, custom fields, dynamic templates and template versions, sender identities, and global and group suppressions, and read and clear blocks, bounces, invalid emails, and spam reports. ([#30844](https://github.com/mastra-ai/mastra/pull/30844))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const sendgridAgent = new Agent({
    id: 'sendgrid-agent',
    name: 'SendGrid agent',
    instructions: 'Use the connected SendGrid tools to manage contacts, lists, and templates.',
    model: 'openai/gpt-5.6',
    tools: tools({ providers: ['sendgrid'] }),
  });
  ```

### Patch Changes

- Fixed `anthropic_cancel_message_batch` failing after a successful cancel. Anthropic returns `null` for a batch's end time, archive time, and results URL until they exist, and the tool rejected those nulls even though the batch was cancelled. It now leaves those fields out of the result, as the other batch tools already do. ([#31180](https://github.com/mastra-ai/mastra/pull/31180))

- Stopped publishing JavaScript source maps (`.js.map` and `.cjs.map` files) and their `//# sourceMappingURL=` comments. They made up more than half of the installed size of some packages and pointed at `src/*.ts` files that are not included in the package. ([#31176](https://github.com/mastra-ai/mastra/pull/31176))

- Stopped publishing TypeScript declaration map files (`.d.ts.map`). They pointed at source files that are not included in the package, so they could not be used after install. Installs are smaller (about 1,050 fewer files and 2 MB less for `@mastra/core`), and go to definition and type checking work exactly as before. ([#31173](https://github.com/mastra-ai/mastra/pull/31173))

- Updated dependencies [[`16c6902`](https://github.com/mastra-ai/mastra/commit/16c6902f8b971c4950fea55e13a8038022bde8bb), [`8bbaab6`](https://github.com/mastra-ai/mastra/commit/8bbaab64784fac9426f5b2bd0e35f1bd6ae4640a), [`5972780`](https://github.com/mastra-ai/mastra/commit/59727806f9f8dbbaecb31c38875106f4b93aec12), [`d5546d6`](https://github.com/mastra-ai/mastra/commit/d5546d686498ddb3981f4e1e05c322eba9777e07), [`3b11b67`](https://github.com/mastra-ai/mastra/commit/3b11b677ee2c1755c7a6ab2691cb3ac7269cde84), [`16428c7`](https://github.com/mastra-ai/mastra/commit/16428c7ad01ac22cd76a09a6721566d31202b41b), [`7388601`](https://github.com/mastra-ai/mastra/commit/73886018497772a47154f67ce512081d8f3e9818), [`45320c3`](https://github.com/mastra-ai/mastra/commit/45320c334035c969dcef98a91de6ad2a6610c8c0), [`182a01f`](https://github.com/mastra-ai/mastra/commit/182a01f0d684de865c42cb9a1c0cdd61d9009d12), [`3fe2318`](https://github.com/mastra-ai/mastra/commit/3fe2318cba624a0e48cff0ec5c8503bfa0a4804b), [`8fab5e2`](https://github.com/mastra-ai/mastra/commit/8fab5e2fda43beca4be00e43d4f231cdd87fd7fd), [`3fe2318`](https://github.com/mastra-ai/mastra/commit/3fe2318cba624a0e48cff0ec5c8503bfa0a4804b), [`89fb271`](https://github.com/mastra-ai/mastra/commit/89fb27175fd7036b8600241da8a6d288a7f2bae4), [`4aeb6ce`](https://github.com/mastra-ai/mastra/commit/4aeb6ce414105e45b1c36d174258f9165738ecef), [`e3ed577`](https://github.com/mastra-ai/mastra/commit/e3ed57715f9668d9da55e7636ebefa10b141ebc4), [`55a2249`](https://github.com/mastra-ai/mastra/commit/55a2249be2f5505e3022856d477628e6ca2fd9a9)]:
  - @mastra/core@1.86.0-alpha.6
  - @mastra/discord@1.3.5-alpha.0
  - @mastra/mcp@2.11.0-alpha.1
  - @mastra/slack@1.9.1-alpha.0
  - @mastra/teams@0.1.6-alpha.0
  - @mastra/telegram@0.2.6-alpha.0

## 1.5.0-alpha.0

### Minor Changes

- Added an ElevenLabs toolset with 35 tools. Agents can turn text into speech, transcribe audio or video (from base64 audio or a URL), clone voices, compose music from a prompt or an editable composition plan, manage conversational AI agents, voices and voice settings, and pronunciation dictionaries, and read and delete history items, dubbing projects, conversations, and knowledge-base documents. ([#30843](https://github.com/mastra-ai/mastra/pull/30843))

  `elevenlabs_text_to_speech` and `elevenlabs_compose_music` return the audio base64-encoded to your code, while the model only sees a short summary, so audio bytes never fill its context. `elevenlabs_get_user` never returns the account's API key, even though ElevenLabs includes it in the response.

  Voice cloning copies a real person's voice, so require approval for it:

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const elevenlabsAgent = new Agent({
    id: 'elevenlabs-agent',
    name: 'ElevenLabs agent',
    instructions: 'Use the connected ElevenLabs tools to narrate messages, transcribe recordings, and score videos.',
    model: 'openai/gpt-5.6',
    tools: tools({ providers: { elevenlabs: { requireApproval: ['elevenlabs_clone_voice'] } } }),
  });
  ```

- Added a GitLab toolset with 44 tools. Agents can manage projects, groups, issues, merge requests, branches, files, commits, and releases, create and cancel pipelines, and retry jobs. ([#30842](https://github.com/mastra-ai/mastra/pull/30842))

  Connect a GitLab account to your project first (`mastra connect add gitlab`). When running locally, set `MASTRA_PLATFORM_ACCESS_TOKEN` and `MASTRA_PROJECT_ID` in the app's environment so `tools()` can find the connection. Then add the tools to an agent:

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const gitlabAgent = new Agent({
    id: 'gitlab-agent',
    name: 'GitLab agent',
    instructions: 'Use the connected GitLab tools to triage issues and review merge requests.',
    model: 'openai/gpt-5.6',
    tools: tools({ providers: ['gitlab'] }),
  });
  ```

  Project and group paths work raw (`team/app`) or URL-encoded (`team%2Fapp`). Branch names, file paths, and tag names are sent as given, so `release%2Fnext` and `release/next` stay distinct. Project results never include the project's runner registration token.

  Tools refuse ambiguous or no-op input before calling GitLab: an update with nothing to change, a commit action missing the field it needs, a release with duplicate asset links, or a merge request update naming the milestone both by id and by title.

- Added `ConnectClient` and `EventsClient` so your code can manage Mastra platform connections and react to provider events without polling. ([#30320](https://github.com/mastra-ai/mastra/pull/30320))

  **ConnectClient** lists the connections linked to your project, reads credentials, calls providers through the platform proxy, and starts connect and reconnect sessions. Every call has a 15-second timeout by default. Errors now say whether the platform or the provider answered (`source`), carry the platform's problem type (`problemCode`), and include `retryAfterMs` for 429 and 503 responses.

  ```typescript
  import { ConnectClient } from '@mastra/connect';

  const connect = new ConnectClient();
  const [jira] = await connect.listConnections({ providerKeys: ['jira'] });
  const issue = await connect.proxy(jira.id, { method: 'GET', path: '/rest/api/3/issue/ENG-1' });
  ```

  **EventsClient** streams a project's topics from the platform events service. `connectEvents()` delivers the webhooks your connections receive and reconnects on its own. Pass a `cursorStore` and it saves each event you finish handling, so a restart picks up where it stopped; `onGap` tells you when events were trimmed and you should resync.

  ```typescript
  const events = connect.events.connectEvents({
    cursorStore: { load: () => db.get('cursor'), save: cursor => db.set('cursor', cursor) },
    onGap: () => resync(),
  });

  for await (const event of events) {
    await handle(event.integrationId, event.eventType, event.payload);
  }
  ```

  Error messages from the platform and from the connection proxy no longer include your platform access token when the server echoes it back.

### Patch Changes

- Updated dependencies [[`d250e06`](https://github.com/mastra-ai/mastra/commit/d250e06d7c63b02aa0e5b7c61e1e54e07dcad13b), [`9315b28`](https://github.com/mastra-ai/mastra/commit/9315b2895a617947513be1f96d8964037b505f38), [`7c0c1cd`](https://github.com/mastra-ai/mastra/commit/7c0c1cdc9ed1211b3705554bf205a30ef05b0796), [`21a82af`](https://github.com/mastra-ai/mastra/commit/21a82af6e1c08daaa3c2700c98ac95a96e66399e), [`9c4da82`](https://github.com/mastra-ai/mastra/commit/9c4da8282cf9f163691df5c15eed2c89d48534f9), [`0458fdc`](https://github.com/mastra-ai/mastra/commit/0458fdc0c19abc0359746247cb55b71dd4afaf6e), [`4b5c347`](https://github.com/mastra-ai/mastra/commit/4b5c347734329ff434d7cdcb6408c23dfe046540), [`b8af9e3`](https://github.com/mastra-ai/mastra/commit/b8af9e313eb446fadb24454dc18fa19aa08a8cea), [`0280c14`](https://github.com/mastra-ai/mastra/commit/0280c141dae50809cfc7f6bd7e27d1f65432121c), [`ad5059e`](https://github.com/mastra-ai/mastra/commit/ad5059e90c201279628a799f1434a8fe35140b55), [`45b8470`](https://github.com/mastra-ai/mastra/commit/45b847050897411092b1c665cdbcbb59e2bec485), [`0f098fe`](https://github.com/mastra-ai/mastra/commit/0f098fe2425bc467ff9a800c41433efe90c44e58), [`8a0acd5`](https://github.com/mastra-ai/mastra/commit/8a0acd5ab9367a48d100b9c53eeb62362e6ddb72), [`389851e`](https://github.com/mastra-ai/mastra/commit/389851ef0380c222b6223148b8c070a6919b7a8e), [`9c4810b`](https://github.com/mastra-ai/mastra/commit/9c4810b48652bee44663452f136df5e9d9247d40), [`2f04296`](https://github.com/mastra-ai/mastra/commit/2f04296f9b815fde8395a32ddbabd214fdf2f914), [`4e0b782`](https://github.com/mastra-ai/mastra/commit/4e0b7820880774ed87c151d6575ba13820035773), [`a6a5b78`](https://github.com/mastra-ai/mastra/commit/a6a5b7808581c6e7dc086a165580b23138d5e441), [`8a0acd5`](https://github.com/mastra-ai/mastra/commit/8a0acd5ab9367a48d100b9c53eeb62362e6ddb72)]:
  - @mastra/core@1.85.1-alpha.0
  - @mastra/mcp@2.10.1-alpha.0

## 1.4.1

### Patch Changes

- Changed the default model of the OpenAI create-image tool from `gpt-image-1` to `gpt-image-2.5-sunburst`. OpenAI retired `gpt-image-1` on October 23, 2026, so calls that omitted `model` were failing. The default is now a model that works again. ([#30364](https://github.com/mastra-ai/mastra/pull/30364))

- The `resourceId` callback on `userConnectRoutes()` now receives the authenticated user as a typed `MastraUser`, the same `user` that agent callbacks such as `tools` receive. You can read the ID without a cast, and the routes and the agent's tools derive the same resource ID from one value. ([#30340](https://github.com/mastra-ai/mastra/pull/30340))

  ```typescript
  // Before
  userConnectRoutes({ resourceId: ({ user }) => (user as { id: string } | undefined)?.id });

  // After
  userConnectRoutes({ resourceId: ({ user }) => user?.id });
  ```

  `user` is now the normalized user rather than the raw object your auth provider returned. To read provider-specific fields, use `requestContext.get('user')`.

- Fixed `posthog_run_query` failing provider-response validation whenever PostHog returned column types, which it does for every query with columns, even `select 1`. PostHog returns column types as `[columnName, clickhouseType]` pairs, such as `[["count()", "UInt64"]]`, and the tool now accepts them and returns them in that shape. The inferred type of `types` in the tool's output changes from `string[]` to `[string, string][]`, and a plain string entry, which PostHog never sends, is now rejected. Fixes [#30528](https://github.com/mastra-ai/mastra/issues/30528). ([#30541](https://github.com/mastra-ai/mastra/pull/30541))

- Updated dependencies [[`7277766`](https://github.com/mastra-ai/mastra/commit/7277766d6c967c475675d58ff2d0e5c6d7be7c84), [`5053f97`](https://github.com/mastra-ai/mastra/commit/5053f97664afec569f908f266e04865cbae51868), [`88b4a97`](https://github.com/mastra-ai/mastra/commit/88b4a970426f48731a153e46ed228d0301da32a1), [`33eaa29`](https://github.com/mastra-ai/mastra/commit/33eaa293e28aa8cd86ad68e1eaf44b4929be818d), [`1bac054`](https://github.com/mastra-ai/mastra/commit/1bac054f7a9089d112f2b4732caef0fe9801df71), [`f51098e`](https://github.com/mastra-ai/mastra/commit/f51098e60cbb47a9eac5e458d6d85cd4ef162926), [`51c340a`](https://github.com/mastra-ai/mastra/commit/51c340a7824530b348e157cb6f71094522e2b5c2), [`2788a6d`](https://github.com/mastra-ai/mastra/commit/2788a6d959ec16c454d1ac6564d546f47be8f1eb), [`8ce66cf`](https://github.com/mastra-ai/mastra/commit/8ce66cf4a19e23d5bd73cd861465d89bd0ee8065), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`51c340a`](https://github.com/mastra-ai/mastra/commit/51c340a7824530b348e157cb6f71094522e2b5c2), [`88f94f2`](https://github.com/mastra-ai/mastra/commit/88f94f237acc406efb774367f5ba7bdeaac8e88d), [`7517474`](https://github.com/mastra-ai/mastra/commit/7517474b395a44ca6b7573a16d307ca7964ab3a8), [`bf60feb`](https://github.com/mastra-ai/mastra/commit/bf60feb162e5a4482a7c6767d14a17f9dce212a8), [`7fd6830`](https://github.com/mastra-ai/mastra/commit/7fd6830a26ac38060fa02675b2daef82f2c0ef2e), [`99ec3bd`](https://github.com/mastra-ai/mastra/commit/99ec3bd582a79d85d4c0c09b50ed9ed0830c79d5), [`70f3eba`](https://github.com/mastra-ai/mastra/commit/70f3eba5ecb9870d21582455fb55137663766d50), [`7518c05`](https://github.com/mastra-ai/mastra/commit/7518c05d6f24d37ccebed2a0667e6fe189c3c368), [`b07dd23`](https://github.com/mastra-ai/mastra/commit/b07dd2371304f688a117c441501130853293a14f), [`175b4b5`](https://github.com/mastra-ai/mastra/commit/175b4b5194bd74d82a79c2567aec44ef0cfafa80), [`0eb407e`](https://github.com/mastra-ai/mastra/commit/0eb407ebcce9d87e96cb399df5a3afb265fc2806), [`5266060`](https://github.com/mastra-ai/mastra/commit/5266060ccd0766a14b94109dc4bc9c3d29a1b8f5), [`33fba78`](https://github.com/mastra-ai/mastra/commit/33fba789314c27a9c610095e75f3131ca92831c9), [`cb5f3a5`](https://github.com/mastra-ai/mastra/commit/cb5f3a5c7964e9304c9b2a9141ab971158fe16d4), [`984a8cf`](https://github.com/mastra-ai/mastra/commit/984a8cfd7bc751c3cd4421fb6516482fa863174b), [`984a8cf`](https://github.com/mastra-ai/mastra/commit/984a8cfd7bc751c3cd4421fb6516482fa863174b), [`8ac8822`](https://github.com/mastra-ai/mastra/commit/8ac88228d67a5b3987084adeb40364a333347c97), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`0170d70`](https://github.com/mastra-ai/mastra/commit/0170d700a411ce2b5e64a82bc1133716ae75cbd6), [`189c5dd`](https://github.com/mastra-ai/mastra/commit/189c5ddc674843e4fa67ad8bf03c2c1b9ae7b658), [`9abbec6`](https://github.com/mastra-ai/mastra/commit/9abbec671ccf0826550241d1f1c2d7ff89e5b95b), [`6d14d0e`](https://github.com/mastra-ai/mastra/commit/6d14d0edc4fb03e800d8d86e7e7fa00bf3943b56), [`d929736`](https://github.com/mastra-ai/mastra/commit/d9297364354b6a9c5dc0b870c2cea1e305f5faa1), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`e110fa6`](https://github.com/mastra-ai/mastra/commit/e110fa681a156277eed427ecea7a7bf488b02d37), [`7b9130f`](https://github.com/mastra-ai/mastra/commit/7b9130f50ec0d68daae4ef11bbfaf2d3bc9454ed), [`0278a5c`](https://github.com/mastra-ai/mastra/commit/0278a5ce834fad3cced73cfd19336a34d1bc8f10), [`d5f3546`](https://github.com/mastra-ai/mastra/commit/d5f35468273369ae7d4699d856f5db69e871c8db), [`bbc22ce`](https://github.com/mastra-ai/mastra/commit/bbc22ce1036a18c3d235a556883844b81fe2fecc), [`d5b0012`](https://github.com/mastra-ai/mastra/commit/d5b00123c6098104eda0eb8d39ef0e139a0fe3e3), [`037b9b7`](https://github.com/mastra-ai/mastra/commit/037b9b75a89388b5ecd7ca72799d29107180f211), [`a86a47c`](https://github.com/mastra-ai/mastra/commit/a86a47c7ef92aa3a48b6663336235a43b7535aaa), [`951a18b`](https://github.com/mastra-ai/mastra/commit/951a18b08571b87eae318bcd0f5970b8e70ca3c8), [`d0a2fa4`](https://github.com/mastra-ai/mastra/commit/d0a2fa4e34473a05a582af70270173747c93a938), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`8559e74`](https://github.com/mastra-ai/mastra/commit/8559e74767d2baf74e29f408e5dfa41a0d1007b0), [`7b646a0`](https://github.com/mastra-ai/mastra/commit/7b646a07a8da8aa84ca2a0a4564369c9d2462af5), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`f4458ee`](https://github.com/mastra-ai/mastra/commit/f4458eea7f221a5b741a4846bba9b95139a8aef8), [`a3b4ef9`](https://github.com/mastra-ai/mastra/commit/a3b4ef9ecda76f961cb9992a2c8787d37d8ce1b3), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`c8a35ac`](https://github.com/mastra-ai/mastra/commit/c8a35ac6243eaef8ef1d9e589a7b75bf44904d8b), [`547600d`](https://github.com/mastra-ai/mastra/commit/547600d004e08ecb8b08c84312b535ae5b016c92), [`929c8ab`](https://github.com/mastra-ai/mastra/commit/929c8aba1e3af7bf246b0e8aecc03264730fb913), [`8acea4c`](https://github.com/mastra-ai/mastra/commit/8acea4cc5b97dcfd1e1179f9b40ca34c05f255cf), [`1bae2df`](https://github.com/mastra-ai/mastra/commit/1bae2df59020ede9a2a6096e6bf24500b06a0a86), [`4e206cf`](https://github.com/mastra-ai/mastra/commit/4e206cf1d2e486be84e0de9a9c8dbfd8bedeb222)]:
  - @mastra/core@1.84.0
  - @mastra/mcp@2.10.0

## 1.4.1-alpha.2

### Patch Changes

- Fixed `posthog_run_query` failing provider-response validation whenever PostHog returned column types, which it does for every query with columns, even `select 1`. PostHog returns column types as `[columnName, clickhouseType]` pairs, such as `[["count()", "UInt64"]]`, and the tool now accepts them and returns them in that shape. The inferred type of `types` in the tool's output changes from `string[]` to `[string, string][]`, and a plain string entry, which PostHog never sends, is now rejected. Fixes [#30528](https://github.com/mastra-ai/mastra/issues/30528). ([#30541](https://github.com/mastra-ai/mastra/pull/30541))

- Updated dependencies [[`7518c05`](https://github.com/mastra-ai/mastra/commit/7518c05d6f24d37ccebed2a0667e6fe189c3c368), [`b07dd23`](https://github.com/mastra-ai/mastra/commit/b07dd2371304f688a117c441501130853293a14f), [`33fba78`](https://github.com/mastra-ai/mastra/commit/33fba789314c27a9c610095e75f3131ca92831c9), [`e110fa6`](https://github.com/mastra-ai/mastra/commit/e110fa681a156277eed427ecea7a7bf488b02d37), [`d0a2fa4`](https://github.com/mastra-ai/mastra/commit/d0a2fa4e34473a05a582af70270173747c93a938)]:
  - @mastra/core@1.84.0-alpha.5

## 1.4.1-alpha.1

### Patch Changes

- Updated dependencies [[`88b4a97`](https://github.com/mastra-ai/mastra/commit/88b4a970426f48731a153e46ed228d0301da32a1), [`33eaa29`](https://github.com/mastra-ai/mastra/commit/33eaa293e28aa8cd86ad68e1eaf44b4929be818d), [`0170d70`](https://github.com/mastra-ai/mastra/commit/0170d700a411ce2b5e64a82bc1133716ae75cbd6), [`c8a35ac`](https://github.com/mastra-ai/mastra/commit/c8a35ac6243eaef8ef1d9e589a7b75bf44904d8b)]:
  - @mastra/core@1.84.0-alpha.3
  - @mastra/mcp@2.10.0-alpha.0

## 1.4.1-alpha.0

### Patch Changes

- Changed the default model of the OpenAI create-image tool from `gpt-image-1` to `gpt-image-2.5-sunburst`. OpenAI retired `gpt-image-1` on October 23, 2026, so calls that omitted `model` were failing. The default is now a model that works again. ([#30364](https://github.com/mastra-ai/mastra/pull/30364))

- The `resourceId` callback on `userConnectRoutes()` now receives the authenticated user as a typed `MastraUser`, the same `user` that agent callbacks such as `tools` receive. You can read the ID without a cast, and the routes and the agent's tools derive the same resource ID from one value. ([#30340](https://github.com/mastra-ai/mastra/pull/30340))

  ```typescript
  // Before
  userConnectRoutes({ resourceId: ({ user }) => (user as { id: string } | undefined)?.id });

  // After
  userConnectRoutes({ resourceId: ({ user }) => user?.id });
  ```

  `user` is now the normalized user rather than the raw object your auth provider returned. To read provider-specific fields, use `requestContext.get('user')`.

- Updated dependencies [[`1bac054`](https://github.com/mastra-ai/mastra/commit/1bac054f7a9089d112f2b4732caef0fe9801df71), [`f51098e`](https://github.com/mastra-ai/mastra/commit/f51098e60cbb47a9eac5e458d6d85cd4ef162926), [`51c340a`](https://github.com/mastra-ai/mastra/commit/51c340a7824530b348e157cb6f71094522e2b5c2), [`2788a6d`](https://github.com/mastra-ai/mastra/commit/2788a6d959ec16c454d1ac6564d546f47be8f1eb), [`51c340a`](https://github.com/mastra-ai/mastra/commit/51c340a7824530b348e157cb6f71094522e2b5c2), [`7fd6830`](https://github.com/mastra-ai/mastra/commit/7fd6830a26ac38060fa02675b2daef82f2c0ef2e), [`99ec3bd`](https://github.com/mastra-ai/mastra/commit/99ec3bd582a79d85d4c0c09b50ed9ed0830c79d5), [`70f3eba`](https://github.com/mastra-ai/mastra/commit/70f3eba5ecb9870d21582455fb55137663766d50), [`cb5f3a5`](https://github.com/mastra-ai/mastra/commit/cb5f3a5c7964e9304c9b2a9141ab971158fe16d4), [`8ac8822`](https://github.com/mastra-ai/mastra/commit/8ac88228d67a5b3987084adeb40364a333347c97), [`6d14d0e`](https://github.com/mastra-ai/mastra/commit/6d14d0edc4fb03e800d8d86e7e7fa00bf3943b56), [`7b9130f`](https://github.com/mastra-ai/mastra/commit/7b9130f50ec0d68daae4ef11bbfaf2d3bc9454ed), [`0278a5c`](https://github.com/mastra-ai/mastra/commit/0278a5ce834fad3cced73cfd19336a34d1bc8f10), [`a86a47c`](https://github.com/mastra-ai/mastra/commit/a86a47c7ef92aa3a48b6663336235a43b7535aaa), [`8559e74`](https://github.com/mastra-ai/mastra/commit/8559e74767d2baf74e29f408e5dfa41a0d1007b0), [`7b646a0`](https://github.com/mastra-ai/mastra/commit/7b646a07a8da8aa84ca2a0a4564369c9d2462af5), [`8acea4c`](https://github.com/mastra-ai/mastra/commit/8acea4cc5b97dcfd1e1179f9b40ca34c05f255cf)]:
  - @mastra/core@1.84.0-alpha.1

## 1.4.0

### Minor Changes

- Added `codeMode()` to the `tools()` resolver so agents can use connected tools through Code Mode. The agent writes one TypeScript program that calls the connected tools as functions, instead of calling each tool in its own step. This helps with tasks that fan out across many calls or providers. ([#29583](https://github.com/mastra-ai/mastra/pull/29583))

  ```ts
  import { tools } from '@mastra/connect';
  import { LocalSandbox } from '@mastra/core/workspace';

  const code = tools().codeMode({ sandbox: new LocalSandbox() });

  const agent = new Agent({
    instructions: async ctx => ['You are helpful.', await code.instructions(ctx)],
    tools: code.tools,
    // ...
  });
  ```

  The functions available to the program follow the current connections on every request. Tools that need approval and `request_connection` stay direct agent tools, so the agent still waits for approval and can still pause on a connect prompt.

  When many providers are connected, Code Mode lists only function names in the instructions and gives the agent a `search_functions` tool that returns the declarations it needs, so the instructions stay small. This turns on by itself above about 10,000 tokens of declarations; set `toolSearch: true` or `false` to choose.

### Patch Changes

- Fixed the Excel delete workbook tool failing with a "resource locked" error after the agent edited the workbook. Excel can keep a workbook locked for up to 30 minutes after cell edits, which previously made deletes fail until the lock expired. ([#30065](https://github.com/mastra-ai/mastra/pull/30065))

- Fixed `fireflies_get_transcript` failing with a validation error on most real Fireflies transcripts. Fireflies sends summary keywords as a list and speaker ids as numbers; the tool now accepts both and still returns keywords as one comma-separated string and speaker ids as strings. Fixes [#29401](https://github.com/mastra-ai/mastra/issues/29401). ([#29538](https://github.com/mastra-ai/mastra/pull/29538))

- Require `@mastra/core >=1.83.0-0 <2.0.0-0` when installing MCP or Connect to avoid imports missing from core 1.82. For existing installations, upgrade core alongside these packages (for example, replace `@mastra/core@1.82.0` with `@mastra/core@1.83.0`). ([#30125](https://github.com/mastra-ai/mastra/pull/30125))

- Now requires `@mastra/core` 1.82.0 or later, matching the minimum required by `@mastra/mcp`. ([#29331](https://github.com/mastra-ai/mastra/pull/29331))

- Updated dependencies [[`1689ce3`](https://github.com/mastra-ai/mastra/commit/1689ce38e1d66df6f474acd5db65f46315a02c23), [`4e7dbf9`](https://github.com/mastra-ai/mastra/commit/4e7dbf9cc3f10f8ae4d93f4cd4c2892bd2cd6554), [`56f654f`](https://github.com/mastra-ai/mastra/commit/56f654fc0d17ce3e81ff9a9b9563cde2b7c9d417), [`a0068a9`](https://github.com/mastra-ai/mastra/commit/a0068a9ad1fb0a31ae60a07ecbeae41a32ea4081), [`067314b`](https://github.com/mastra-ai/mastra/commit/067314bcb3372d763f087a74b79c912c9645ca08), [`38327de`](https://github.com/mastra-ai/mastra/commit/38327de07a169a6d5ce8ab8fc2075caec112d6f3), [`1a078af`](https://github.com/mastra-ai/mastra/commit/1a078afbb1cb4ac73eca047e80d366c57e83e5e8), [`4fcc168`](https://github.com/mastra-ai/mastra/commit/4fcc168fa1b65b77e622a3d6d7a88041cd3d0843), [`f071044`](https://github.com/mastra-ai/mastra/commit/f0710446e02325f645e1e1023261092657ca30d4), [`a3caf25`](https://github.com/mastra-ai/mastra/commit/a3caf25629671bb76fdfdef77189443b02f550b8), [`d7fa576`](https://github.com/mastra-ai/mastra/commit/d7fa57619b0a941c9908bc9e5d171e0174277e95), [`2770567`](https://github.com/mastra-ai/mastra/commit/27705673f2d33b5094a25cfb538d87d81ad9f2c8), [`392c7b6`](https://github.com/mastra-ai/mastra/commit/392c7b69d51e19c38eea64098b72567592479cc8), [`4ba2bde`](https://github.com/mastra-ai/mastra/commit/4ba2bdef8973889c664c14ff1e221016c94eb3f4), [`58a66b0`](https://github.com/mastra-ai/mastra/commit/58a66b01d9b08e7b59c27fc3ab68eb90be13c0ed), [`834b0d2`](https://github.com/mastra-ai/mastra/commit/834b0d282822d0cc91b73f47c4e546d684c1ede3), [`bb0fcd6`](https://github.com/mastra-ai/mastra/commit/bb0fcd6211a416cece10c20e11f6f3cb70b4c93b), [`ac2a640`](https://github.com/mastra-ai/mastra/commit/ac2a6401a09e2177555369cff2f7ad15f2cc7286), [`ce86e53`](https://github.com/mastra-ai/mastra/commit/ce86e5327a0e835e26792e238dacc2c15a777bbf), [`3655736`](https://github.com/mastra-ai/mastra/commit/3655736ec9dc2e1d03d0af3c6be812ccddfc8223), [`94b1641`](https://github.com/mastra-ai/mastra/commit/94b1641919dd90455131b16cd0572ce28008781b), [`749c09c`](https://github.com/mastra-ai/mastra/commit/749c09cf9120ff36cfa965444e2f0472b37c00ee), [`8279c30`](https://github.com/mastra-ai/mastra/commit/8279c3073737dd1c228b5df15416ca4ce7e0c00c), [`459757f`](https://github.com/mastra-ai/mastra/commit/459757f07de6905c6abdfc3b08a7f48a808dcc6b), [`c860b9b`](https://github.com/mastra-ai/mastra/commit/c860b9bb438d16fc8dcd81dbfabf1e481725cb6f), [`aa49b04`](https://github.com/mastra-ai/mastra/commit/aa49b049d00a90851c3209e6dac1c6f30ddedceb), [`49eaabb`](https://github.com/mastra-ai/mastra/commit/49eaabb19b1a28e3614cc79e82a30ab342530f85), [`d41d7ac`](https://github.com/mastra-ai/mastra/commit/d41d7ac33d29fa71ae8cd37d3af5e52b31b5c277), [`3cf319b`](https://github.com/mastra-ai/mastra/commit/3cf319b5af74aeebb1b70bd29ec539fbd2af4bb8), [`4afecea`](https://github.com/mastra-ai/mastra/commit/4afeceaf2de5ae85e9c14d25227805ebaf3eaace), [`8960f55`](https://github.com/mastra-ai/mastra/commit/8960f55dec7ebf39b460ee8664509d2924065b86), [`bfda77d`](https://github.com/mastra-ai/mastra/commit/bfda77de9773c383f23101cde8f4ee12af8bff19), [`bc9d8d4`](https://github.com/mastra-ai/mastra/commit/bc9d8d482cec626ef2107f1cbd5a05febceaa491), [`8a10dfe`](https://github.com/mastra-ai/mastra/commit/8a10dfe648610a6687d1e4ecc10a0a81e3d80c4c), [`b518fc9`](https://github.com/mastra-ai/mastra/commit/b518fc9abeb05093aff4b1bb3e74f018e3612078), [`d0cc2fd`](https://github.com/mastra-ai/mastra/commit/d0cc2fdc13d09179e9747d8067e8e23ed1c5a2a2), [`2d16c84`](https://github.com/mastra-ai/mastra/commit/2d16c84823139420e6757f9e247d5a3f5061d37b), [`72abae6`](https://github.com/mastra-ai/mastra/commit/72abae68ebfb90362bd9c9390768d5feb7a809ab), [`68869db`](https://github.com/mastra-ai/mastra/commit/68869dbb53034aee5868bccef4691af61bf6656e), [`cd369c3`](https://github.com/mastra-ai/mastra/commit/cd369c334cf5af81597d7d61e7419b390f92365b), [`b621401`](https://github.com/mastra-ai/mastra/commit/b62140115989dc564709a5f94c41357eb26bc778), [`d77893a`](https://github.com/mastra-ai/mastra/commit/d77893aed38eefe2dbac21e9fffd872137ee6b92), [`f94beac`](https://github.com/mastra-ai/mastra/commit/f94beac86288cb94e2973c9ed492c8f0d68b919d), [`59a60e4`](https://github.com/mastra-ai/mastra/commit/59a60e42d5985980d1a36cf0bcddeead09283703), [`931c2bb`](https://github.com/mastra-ai/mastra/commit/931c2bb605a2a924844a4b75b2b8319673cc911b), [`22b24cc`](https://github.com/mastra-ai/mastra/commit/22b24cc40ad2923b22e11cfa2b5264b4ae0f1ffc), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`0893940`](https://github.com/mastra-ai/mastra/commit/0893940ca2f2017ccb59432fdd93f63748561e3b), [`66c620c`](https://github.com/mastra-ai/mastra/commit/66c620c086cd4a5d12347a832057290a19cb9db2), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`e58a7d5`](https://github.com/mastra-ai/mastra/commit/e58a7d5cd68b8b7b4fc34051eb5593bbbee63f01), [`5810337`](https://github.com/mastra-ai/mastra/commit/5810337c710fdba9f3e1c3fe982eec8907f2f444), [`9751742`](https://github.com/mastra-ai/mastra/commit/9751742c445864f42c400d235310bfc160342e44), [`ec60314`](https://github.com/mastra-ai/mastra/commit/ec603149745f7592d3d559447f69c65277580c31), [`544224c`](https://github.com/mastra-ai/mastra/commit/544224c38f61d08a0b9952d202366fb3c6cc5bd9), [`efc1fe4`](https://github.com/mastra-ai/mastra/commit/efc1fe40ba8f0f2c01c8509662ac4ff6f98f8c21), [`0f2df1f`](https://github.com/mastra-ai/mastra/commit/0f2df1f3d69c25a5bbb6f1f046df30e5a83b8e2b), [`a169a80`](https://github.com/mastra-ai/mastra/commit/a169a8014cbbfcdeb8c559183c60458540737e74), [`791cf60`](https://github.com/mastra-ai/mastra/commit/791cf606e91badea097b883949dc717689caa49d), [`2cfa924`](https://github.com/mastra-ai/mastra/commit/2cfa92405b0e0f8b644dd47c4f55abb4dce573c9), [`c3ef10e`](https://github.com/mastra-ai/mastra/commit/c3ef10ee3094f9d30d2aca6d59ef224b0340d6ba), [`c0bad48`](https://github.com/mastra-ai/mastra/commit/c0bad48e3a7abef3d8f14fa2c194e09e0f431bba), [`5ff479a`](https://github.com/mastra-ai/mastra/commit/5ff479a34b6b0151da2699a347f8e680b8d558ae), [`69f5d83`](https://github.com/mastra-ai/mastra/commit/69f5d8314707700ca48b38bcdea0d31580618cdc), [`2053c88`](https://github.com/mastra-ai/mastra/commit/2053c881ed7a13c43d3932e1938e2f94ef226b4f), [`42bc816`](https://github.com/mastra-ai/mastra/commit/42bc816c076197c376b0502cec85c9b8a2e22a43), [`7082623`](https://github.com/mastra-ai/mastra/commit/708262393a15c45a03bf2f58ea8c14b42aa1a2a4), [`b31cbe2`](https://github.com/mastra-ai/mastra/commit/b31cbe2888f890383629d20c853e21f870dee5a6), [`964e1ba`](https://github.com/mastra-ai/mastra/commit/964e1baa24a5a383c86b9f3aa639d488e8742b13), [`b5acfcd`](https://github.com/mastra-ai/mastra/commit/b5acfcdff695b5c3f42512e4939b3b0eed71ac44), [`aa67776`](https://github.com/mastra-ai/mastra/commit/aa6777693de4d78758e8c4f57e5592fe10bb0b03), [`df4b70b`](https://github.com/mastra-ai/mastra/commit/df4b70bd4185ce7c56699aac76321e64e59d7cdd), [`6ef0741`](https://github.com/mastra-ai/mastra/commit/6ef07410a40f69ebe316db2bd3190cd43177a46a), [`f611832`](https://github.com/mastra-ai/mastra/commit/f611832d661439f6b2aada795dcc16efdc2b12c3), [`166ad37`](https://github.com/mastra-ai/mastra/commit/166ad37debf0266fad6121c2f939f8575aba1512), [`bfedbfe`](https://github.com/mastra-ai/mastra/commit/bfedbfe5a8e5721cba782efb4652be84e9fecc04), [`311d434`](https://github.com/mastra-ai/mastra/commit/311d4342cc61e9f5a621625e28e483a892fda6bc), [`c9140d2`](https://github.com/mastra-ai/mastra/commit/c9140d2d4d16dfd674f163cd0a83e28593969c04), [`a836d09`](https://github.com/mastra-ai/mastra/commit/a836d09a43c3c471b5bfced711731355bf26db26), [`bdd8fee`](https://github.com/mastra-ai/mastra/commit/bdd8fee1e28a3b23d2f62fa740e10bc771ea2fc8), [`afa19de`](https://github.com/mastra-ai/mastra/commit/afa19de57d0c578cb01ddc648baacddb6a5a87ae), [`2d42846`](https://github.com/mastra-ai/mastra/commit/2d4284603a4b3dad68d3621c5ce6990ea20d8d7e), [`392c7b6`](https://github.com/mastra-ai/mastra/commit/392c7b69d51e19c38eea64098b72567592479cc8), [`a873e2d`](https://github.com/mastra-ai/mastra/commit/a873e2df4335b4cd7d50d4d2d26b166f976af9e3), [`ebbea50`](https://github.com/mastra-ai/mastra/commit/ebbea50d38f2f4996675fbf33c047d1fd63dfd05), [`c3ef10e`](https://github.com/mastra-ai/mastra/commit/c3ef10ee3094f9d30d2aca6d59ef224b0340d6ba), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`b4fdcf5`](https://github.com/mastra-ai/mastra/commit/b4fdcf59a5df1baeb0c4683bb1e6e0175a37df6d), [`944d4bc`](https://github.com/mastra-ai/mastra/commit/944d4bcb13c98c326f326b5a9d870b8a613bf4f5), [`944d4bc`](https://github.com/mastra-ai/mastra/commit/944d4bcb13c98c326f326b5a9d870b8a613bf4f5), [`d6a5f98`](https://github.com/mastra-ai/mastra/commit/d6a5f98df3a1f6d11743e0bdf150358d7db4dd40), [`a0cd52c`](https://github.com/mastra-ai/mastra/commit/a0cd52cdc15c67c5e3d225b90428efde1c15d8a3), [`d6a5f98`](https://github.com/mastra-ai/mastra/commit/d6a5f98df3a1f6d11743e0bdf150358d7db4dd40), [`01b2b95`](https://github.com/mastra-ai/mastra/commit/01b2b958af4a2a609e20ae2e39c0201383631760), [`69f481c`](https://github.com/mastra-ai/mastra/commit/69f481cb1e83f67d50cf83dd0baa6c9333609d48), [`c1fb13f`](https://github.com/mastra-ai/mastra/commit/c1fb13f325096d244285907d0dd4b0ad35d2cfca), [`4884ee0`](https://github.com/mastra-ai/mastra/commit/4884ee08a067dd82176c57ca54bdfec02eda97ea), [`4854e36`](https://github.com/mastra-ai/mastra/commit/4854e3641931c984a5b3941371a4f0fa58eafd0e), [`a5d56cd`](https://github.com/mastra-ai/mastra/commit/a5d56cd4aaec46f84a1217ab2dd62375b6b5e354), [`23308f9`](https://github.com/mastra-ai/mastra/commit/23308f9c193ef852c28f6ec1c6e872f75363c5f7), [`5e3c087`](https://github.com/mastra-ai/mastra/commit/5e3c087082fd8e2d6b2fffe304bf02977530f549), [`49e7108`](https://github.com/mastra-ai/mastra/commit/49e71082bd2c36cd20d7f4ba62bb3666e108968b), [`4cfa256`](https://github.com/mastra-ai/mastra/commit/4cfa256801f6b7e909daa5ed5d14c77b9fb24197), [`e344f15`](https://github.com/mastra-ai/mastra/commit/e344f157171c02d43c41bd6f4a4487e0215726af), [`9730315`](https://github.com/mastra-ai/mastra/commit/9730315a2fddf51580599030916d43b17e1ca553), [`a30ee08`](https://github.com/mastra-ai/mastra/commit/a30ee08ccd27aa8c6ff8721640ff0b8df9baae67), [`c351978`](https://github.com/mastra-ai/mastra/commit/c3519781275689a562e9347121b6316c909c5cdb), [`7358ad7`](https://github.com/mastra-ai/mastra/commit/7358ad73a381765572858d520f8170ab59e88514), [`834b0d2`](https://github.com/mastra-ai/mastra/commit/834b0d282822d0cc91b73f47c4e546d684c1ede3), [`f9feb98`](https://github.com/mastra-ai/mastra/commit/f9feb98ba33a362ace4db6ad8ec6ac01ca933ca5), [`7f0d2fd`](https://github.com/mastra-ai/mastra/commit/7f0d2fd4b6c304ad851232b5969d96fdb20aa06a), [`36bbc29`](https://github.com/mastra-ai/mastra/commit/36bbc291292170e68774d6e9a7c76b6a5d930dd8), [`bf9212b`](https://github.com/mastra-ai/mastra/commit/bf9212b308c1d418cac64d54aa380dac324db1bd), [`5251e71`](https://github.com/mastra-ai/mastra/commit/5251e7199e71278ccfde7ca2d33320b3ea681731), [`33d1dc2`](https://github.com/mastra-ai/mastra/commit/33d1dc21107c402d244b3ac372d309e0d8e73199), [`5de12fc`](https://github.com/mastra-ai/mastra/commit/5de12fce63626abb87fcb09d7628951e7ad96b4a), [`b0ef22e`](https://github.com/mastra-ai/mastra/commit/b0ef22e7bfeb309c456d5c54528d579c4ac9e863), [`987566e`](https://github.com/mastra-ai/mastra/commit/987566e88240ab94581fdaaf34dfdd9a099ad232), [`b93d804`](https://github.com/mastra-ai/mastra/commit/b93d804a7a406d834389e686687b06d22ea2e4f1), [`8ad7773`](https://github.com/mastra-ai/mastra/commit/8ad7773cd4f50dd344f047547074607f5bb81ff6), [`ed1cecb`](https://github.com/mastra-ai/mastra/commit/ed1cecba5c26a73600640f74e9a1c9d322271b23), [`79906e7`](https://github.com/mastra-ai/mastra/commit/79906e7b9facd00c8745ea7fdeb3eb83a7e2308b), [`4cd4c46`](https://github.com/mastra-ai/mastra/commit/4cd4c46e546d44c556fce4d731cac03cad4f88c4), [`9e5b108`](https://github.com/mastra-ai/mastra/commit/9e5b1082cbe2454c377b3328cd8a0085e7452d1a), [`6b8f215`](https://github.com/mastra-ai/mastra/commit/6b8f215e1fadcba2d0e3ad6a1a9222f8f2c6da79), [`c0d3bfd`](https://github.com/mastra-ai/mastra/commit/c0d3bfdc43d5c9ded75b7373e0ac943c567e2781), [`b31cbe2`](https://github.com/mastra-ai/mastra/commit/b31cbe2888f890383629d20c853e21f870dee5a6), [`6f7eb69`](https://github.com/mastra-ai/mastra/commit/6f7eb696e9c629f5659072947fbed0e09d5e02d3), [`a7c4069`](https://github.com/mastra-ai/mastra/commit/a7c4069df2d7207a74916e2ced5cc35dc42bf3b6), [`3dbe6f4`](https://github.com/mastra-ai/mastra/commit/3dbe6f4314d58d9f084b40d561a07c2636c18d26), [`0b24f9c`](https://github.com/mastra-ai/mastra/commit/0b24f9cdb0b0835289acbc860c4bb29934845534), [`f7320ab`](https://github.com/mastra-ai/mastra/commit/f7320abd205aa865e3ae467b7bf82373af30a6aa), [`0f496bd`](https://github.com/mastra-ai/mastra/commit/0f496bd3c1cc7f07d2e4ecb3005d480406b3d342), [`53b9bf6`](https://github.com/mastra-ai/mastra/commit/53b9bf64ba6440df72a440c8ec12b551cede7b83), [`92f9771`](https://github.com/mastra-ai/mastra/commit/92f9771a0fefaf6e23541ac702850da63bfe4ef9), [`d6a5f98`](https://github.com/mastra-ai/mastra/commit/d6a5f98df3a1f6d11743e0bdf150358d7db4dd40), [`459757f`](https://github.com/mastra-ai/mastra/commit/459757f07de6905c6abdfc3b08a7f48a808dcc6b), [`ab4c3fa`](https://github.com/mastra-ai/mastra/commit/ab4c3fafdbd5ff84dde97fa936e1e55d70ef3e4b), [`832fb19`](https://github.com/mastra-ai/mastra/commit/832fb190f72fe8e0fc82e48ade5aaacdd4dbb2f7), [`579eb07`](https://github.com/mastra-ai/mastra/commit/579eb0744bcf2d7c22cdc90fb2b3ed356e054b9b), [`223204c`](https://github.com/mastra-ai/mastra/commit/223204cd3eb1b9e54a7be0130d2bf2e6c957b9cf), [`2f93851`](https://github.com/mastra-ai/mastra/commit/2f93851c37410a9d9740263a636e802ef9ee2f8d), [`e349d05`](https://github.com/mastra-ai/mastra/commit/e349d05edd35a1889a4122f296693a15a8125a27), [`a169a80`](https://github.com/mastra-ai/mastra/commit/a169a8014cbbfcdeb8c559183c60458540737e74), [`8d4abc4`](https://github.com/mastra-ai/mastra/commit/8d4abc4f88232edceb599ed2ae76386d73371491), [`eb683b4`](https://github.com/mastra-ai/mastra/commit/eb683b45fe2ad645ae81c419d405aa2327a053e3), [`de005a4`](https://github.com/mastra-ai/mastra/commit/de005a43d8703d36c5dd25d7ddd1f618ea98bf55), [`ce03237`](https://github.com/mastra-ai/mastra/commit/ce03237b34fa0db44de087b367a429c83e75e3b3), [`75983cd`](https://github.com/mastra-ai/mastra/commit/75983cdb05ffa4f70aac528220c7fbe5cfa2baf3)]:
  - @mastra/core@1.83.0
  - @mastra/slack@1.9.0
  - @mastra/mcp@2.9.0
  - @mastra/teams@0.1.5
  - @mastra/discord@1.3.4

## 1.4.0-alpha.6

### Patch Changes

- Updated dependencies [[`4fcc168`](https://github.com/mastra-ai/mastra/commit/4fcc168fa1b65b77e622a3d6d7a88041cd3d0843), [`2770567`](https://github.com/mastra-ai/mastra/commit/27705673f2d33b5094a25cfb538d87d81ad9f2c8), [`392c7b6`](https://github.com/mastra-ai/mastra/commit/392c7b69d51e19c38eea64098b72567592479cc8), [`4ba2bde`](https://github.com/mastra-ai/mastra/commit/4ba2bdef8973889c664c14ff1e221016c94eb3f4), [`834b0d2`](https://github.com/mastra-ai/mastra/commit/834b0d282822d0cc91b73f47c4e546d684c1ede3), [`e58a7d5`](https://github.com/mastra-ai/mastra/commit/e58a7d5cd68b8b7b4fc34051eb5593bbbee63f01), [`5ff479a`](https://github.com/mastra-ai/mastra/commit/5ff479a34b6b0151da2699a347f8e680b8d558ae), [`392c7b6`](https://github.com/mastra-ai/mastra/commit/392c7b69d51e19c38eea64098b72567592479cc8), [`834b0d2`](https://github.com/mastra-ai/mastra/commit/834b0d282822d0cc91b73f47c4e546d684c1ede3), [`5251e71`](https://github.com/mastra-ai/mastra/commit/5251e7199e71278ccfde7ca2d33320b3ea681731), [`c0d3bfd`](https://github.com/mastra-ai/mastra/commit/c0d3bfdc43d5c9ded75b7373e0ac943c567e2781), [`0b24f9c`](https://github.com/mastra-ai/mastra/commit/0b24f9cdb0b0835289acbc860c4bb29934845534), [`8d4abc4`](https://github.com/mastra-ai/mastra/commit/8d4abc4f88232edceb599ed2ae76386d73371491)]:
  - @mastra/core@1.83.0-alpha.13
  - @mastra/mcp@2.9.0-alpha.5
  - @mastra/discord@1.3.4-alpha.0

## 1.4.0-alpha.5

### Patch Changes

- Require `@mastra/core >=1.83.0-0 <2.0.0-0` when installing MCP or Connect to avoid imports missing from core 1.82. For existing installations, upgrade core alongside these packages (for example, replace `@mastra/core@1.82.0` with `@mastra/core@1.83.0`). ([#30125](https://github.com/mastra-ai/mastra/pull/30125))

- Updated dependencies [[`d7fa576`](https://github.com/mastra-ai/mastra/commit/d7fa57619b0a941c9908bc9e5d171e0174277e95), [`efc1fe4`](https://github.com/mastra-ai/mastra/commit/efc1fe40ba8f0f2c01c8509662ac4ff6f98f8c21), [`2d42846`](https://github.com/mastra-ai/mastra/commit/2d4284603a4b3dad68d3621c5ce6990ea20d8d7e), [`5e3c087`](https://github.com/mastra-ai/mastra/commit/5e3c087082fd8e2d6b2fffe304bf02977530f549), [`3dbe6f4`](https://github.com/mastra-ai/mastra/commit/3dbe6f4314d58d9f084b40d561a07c2636c18d26), [`53b9bf6`](https://github.com/mastra-ai/mastra/commit/53b9bf64ba6440df72a440c8ec12b551cede7b83)]:
  - @mastra/core@1.83.0-alpha.10
  - @mastra/mcp@2.9.0-alpha.4

## 1.4.0-alpha.4

### Minor Changes

- Added `codeMode()` to the `tools()` resolver so agents can use connected tools through Code Mode. The agent writes one TypeScript program that calls the connected tools as functions, instead of calling each tool in its own step. This helps with tasks that fan out across many calls or providers. ([#29583](https://github.com/mastra-ai/mastra/pull/29583))

  ```ts
  import { tools } from '@mastra/connect';
  import { LocalSandbox } from '@mastra/core/workspace';

  const code = tools().codeMode({ sandbox: new LocalSandbox() });

  const agent = new Agent({
    instructions: async ctx => ['You are helpful.', await code.instructions(ctx)],
    tools: code.tools,
    // ...
  });
  ```

  The functions available to the program follow the current connections on every request. Tools that need approval and `request_connection` stay direct agent tools, so the agent still waits for approval and can still pause on a connect prompt.

  When many providers are connected, Code Mode lists only function names in the instructions and gives the agent a `search_functions` tool that returns the declarations it needs, so the instructions stay small. This turns on by itself above about 10,000 tokens of declarations; set `toolSearch: true` or `false` to choose.

### Patch Changes

- Fixed `fireflies_get_transcript` failing with a validation error on most real Fireflies transcripts. Fireflies sends summary keywords as a list and speaker ids as numbers; the tool now accepts both and still returns keywords as one comma-separated string and speaker ids as strings. Fixes [#29401](https://github.com/mastra-ai/mastra/issues/29401). ([#29538](https://github.com/mastra-ai/mastra/pull/29538))

- Updated dependencies [[`1689ce3`](https://github.com/mastra-ai/mastra/commit/1689ce38e1d66df6f474acd5db65f46315a02c23), [`067314b`](https://github.com/mastra-ai/mastra/commit/067314bcb3372d763f087a74b79c912c9645ca08), [`38327de`](https://github.com/mastra-ai/mastra/commit/38327de07a169a6d5ce8ab8fc2075caec112d6f3), [`aa49b04`](https://github.com/mastra-ai/mastra/commit/aa49b049d00a90851c3209e6dac1c6f30ddedceb), [`a169a80`](https://github.com/mastra-ai/mastra/commit/a169a8014cbbfcdeb8c559183c60458540737e74), [`2053c88`](https://github.com/mastra-ai/mastra/commit/2053c881ed7a13c43d3932e1938e2f94ef226b4f), [`4884ee0`](https://github.com/mastra-ai/mastra/commit/4884ee08a067dd82176c57ca54bdfec02eda97ea), [`49e7108`](https://github.com/mastra-ai/mastra/commit/49e71082bd2c36cd20d7f4ba62bb3666e108968b), [`4cfa256`](https://github.com/mastra-ai/mastra/commit/4cfa256801f6b7e909daa5ed5d14c77b9fb24197), [`7f0d2fd`](https://github.com/mastra-ai/mastra/commit/7f0d2fd4b6c304ad851232b5969d96fdb20aa06a), [`b0ef22e`](https://github.com/mastra-ai/mastra/commit/b0ef22e7bfeb309c456d5c54528d579c4ac9e863), [`a169a80`](https://github.com/mastra-ai/mastra/commit/a169a8014cbbfcdeb8c559183c60458540737e74), [`eb683b4`](https://github.com/mastra-ai/mastra/commit/eb683b45fe2ad645ae81c419d405aa2327a053e3)]:
  - @mastra/core@1.83.0-alpha.9

## 1.3.2-alpha.3

### Patch Changes

- Fixed the Excel delete workbook tool failing with a "resource locked" error after the agent edited the workbook. Excel can keep a workbook locked for up to 30 minutes after cell edits, which previously made deletes fail until the lock expired. ([#30065](https://github.com/mastra-ai/mastra/pull/30065))

- Updated dependencies [[`c860b9b`](https://github.com/mastra-ai/mastra/commit/c860b9bb438d16fc8dcd81dbfabf1e481725cb6f), [`d0cc2fd`](https://github.com/mastra-ai/mastra/commit/d0cc2fdc13d09179e9747d8067e8e23ed1c5a2a2), [`b621401`](https://github.com/mastra-ai/mastra/commit/b62140115989dc564709a5f94c41357eb26bc778), [`59a60e4`](https://github.com/mastra-ai/mastra/commit/59a60e42d5985980d1a36cf0bcddeead09283703), [`9751742`](https://github.com/mastra-ai/mastra/commit/9751742c445864f42c400d235310bfc160342e44), [`7082623`](https://github.com/mastra-ai/mastra/commit/708262393a15c45a03bf2f58ea8c14b42aa1a2a4), [`166ad37`](https://github.com/mastra-ai/mastra/commit/166ad37debf0266fad6121c2f939f8575aba1512), [`afa19de`](https://github.com/mastra-ai/mastra/commit/afa19de57d0c578cb01ddc648baacddb6a5a87ae)]:
  - @mastra/core@1.83.0-alpha.8

## 1.3.2-alpha.2

### Patch Changes

- Updated dependencies [[`58a66b0`](https://github.com/mastra-ai/mastra/commit/58a66b01d9b08e7b59c27fc3ab68eb90be13c0ed), [`ac2a640`](https://github.com/mastra-ai/mastra/commit/ac2a6401a09e2177555369cff2f7ad15f2cc7286), [`94b1641`](https://github.com/mastra-ai/mastra/commit/94b1641919dd90455131b16cd0572ce28008781b), [`8279c30`](https://github.com/mastra-ai/mastra/commit/8279c3073737dd1c228b5df15416ca4ce7e0c00c), [`bc9d8d4`](https://github.com/mastra-ai/mastra/commit/bc9d8d482cec626ef2107f1cbd5a05febceaa491), [`8a10dfe`](https://github.com/mastra-ai/mastra/commit/8a10dfe648610a6687d1e4ecc10a0a81e3d80c4c), [`d77893a`](https://github.com/mastra-ai/mastra/commit/d77893aed38eefe2dbac21e9fffd872137ee6b92), [`791cf60`](https://github.com/mastra-ai/mastra/commit/791cf606e91badea097b883949dc717689caa49d), [`b31cbe2`](https://github.com/mastra-ai/mastra/commit/b31cbe2888f890383629d20c853e21f870dee5a6), [`bfedbfe`](https://github.com/mastra-ai/mastra/commit/bfedbfe5a8e5721cba782efb4652be84e9fecc04), [`c9140d2`](https://github.com/mastra-ai/mastra/commit/c9140d2d4d16dfd674f163cd0a83e28593969c04), [`a836d09`](https://github.com/mastra-ai/mastra/commit/a836d09a43c3c471b5bfced711731355bf26db26), [`4854e36`](https://github.com/mastra-ai/mastra/commit/4854e3641931c984a5b3941371a4f0fa58eafd0e), [`7358ad7`](https://github.com/mastra-ai/mastra/commit/7358ad73a381765572858d520f8170ab59e88514), [`b93d804`](https://github.com/mastra-ai/mastra/commit/b93d804a7a406d834389e686687b06d22ea2e4f1), [`ed1cecb`](https://github.com/mastra-ai/mastra/commit/ed1cecba5c26a73600640f74e9a1c9d322271b23), [`4cd4c46`](https://github.com/mastra-ai/mastra/commit/4cd4c46e546d44c556fce4d731cac03cad4f88c4), [`9e5b108`](https://github.com/mastra-ai/mastra/commit/9e5b1082cbe2454c377b3328cd8a0085e7452d1a), [`b31cbe2`](https://github.com/mastra-ai/mastra/commit/b31cbe2888f890383629d20c853e21f870dee5a6), [`28ddc16`](https://github.com/mastra-ai/mastra/commit/28ddc161a441fdc3ecbdcc1168dee773f1f25243), [`0f496bd`](https://github.com/mastra-ai/mastra/commit/0f496bd3c1cc7f07d2e4ecb3005d480406b3d342), [`de005a4`](https://github.com/mastra-ai/mastra/commit/de005a43d8703d36c5dd25d7ddd1f618ea98bf55)]:
  - @mastra/core@1.83.0-alpha.3
  - @mastra/slack@1.9.0-alpha.0

## 1.3.2-alpha.1

### Patch Changes

- Updated dependencies [[`a0068a9`](https://github.com/mastra-ai/mastra/commit/a0068a9ad1fb0a31ae60a07ecbeae41a32ea4081), [`bb0fcd6`](https://github.com/mastra-ai/mastra/commit/bb0fcd6211a416cece10c20e11f6f3cb70b4c93b), [`459757f`](https://github.com/mastra-ai/mastra/commit/459757f07de6905c6abdfc3b08a7f48a808dcc6b), [`3cf319b`](https://github.com/mastra-ai/mastra/commit/3cf319b5af74aeebb1b70bd29ec539fbd2af4bb8), [`8960f55`](https://github.com/mastra-ai/mastra/commit/8960f55dec7ebf39b460ee8664509d2924065b86), [`b518fc9`](https://github.com/mastra-ai/mastra/commit/b518fc9abeb05093aff4b1bb3e74f018e3612078), [`68869db`](https://github.com/mastra-ai/mastra/commit/68869dbb53034aee5868bccef4691af61bf6656e), [`cd369c3`](https://github.com/mastra-ai/mastra/commit/cd369c334cf5af81597d7d61e7419b390f92365b), [`f94beac`](https://github.com/mastra-ai/mastra/commit/f94beac86288cb94e2973c9ed492c8f0d68b919d), [`544224c`](https://github.com/mastra-ai/mastra/commit/544224c38f61d08a0b9952d202366fb3c6cc5bd9), [`a873e2d`](https://github.com/mastra-ai/mastra/commit/a873e2df4335b4cd7d50d4d2d26b166f976af9e3), [`d6a5f98`](https://github.com/mastra-ai/mastra/commit/d6a5f98df3a1f6d11743e0bdf150358d7db4dd40), [`d6a5f98`](https://github.com/mastra-ai/mastra/commit/d6a5f98df3a1f6d11743e0bdf150358d7db4dd40), [`23308f9`](https://github.com/mastra-ai/mastra/commit/23308f9c193ef852c28f6ec1c6e872f75363c5f7), [`36bbc29`](https://github.com/mastra-ai/mastra/commit/36bbc291292170e68774d6e9a7c76b6a5d930dd8), [`f7320ab`](https://github.com/mastra-ai/mastra/commit/f7320abd205aa865e3ae467b7bf82373af30a6aa), [`d6a5f98`](https://github.com/mastra-ai/mastra/commit/d6a5f98df3a1f6d11743e0bdf150358d7db4dd40), [`459757f`](https://github.com/mastra-ai/mastra/commit/459757f07de6905c6abdfc3b08a7f48a808dcc6b), [`579eb07`](https://github.com/mastra-ai/mastra/commit/579eb0744bcf2d7c22cdc90fb2b3ed356e054b9b), [`2f93851`](https://github.com/mastra-ai/mastra/commit/2f93851c37410a9d9740263a636e802ef9ee2f8d), [`75983cd`](https://github.com/mastra-ai/mastra/commit/75983cdb05ffa4f70aac528220c7fbe5cfa2baf3)]:
  - @mastra/core@1.83.0-alpha.1
  - @mastra/mcp@2.9.0-alpha.1
  - @mastra/teams@0.1.5-alpha.0

## 1.3.2-alpha.0

### Patch Changes

- Now requires `@mastra/core` 1.82.0 or later, matching the minimum required by `@mastra/mcp`. ([#29331](https://github.com/mastra-ai/mastra/pull/29331))

- Updated dependencies [[`1a078af`](https://github.com/mastra-ai/mastra/commit/1a078afbb1cb4ac73eca047e80d366c57e83e5e8), [`a3caf25`](https://github.com/mastra-ai/mastra/commit/a3caf25629671bb76fdfdef77189443b02f550b8), [`49eaabb`](https://github.com/mastra-ai/mastra/commit/49eaabb19b1a28e3614cc79e82a30ab342530f85), [`4afecea`](https://github.com/mastra-ai/mastra/commit/4afeceaf2de5ae85e9c14d25227805ebaf3eaace), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`0893940`](https://github.com/mastra-ai/mastra/commit/0893940ca2f2017ccb59432fdd93f63748561e3b), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`0f2df1f`](https://github.com/mastra-ai/mastra/commit/0f2df1f3d69c25a5bbb6f1f046df30e5a83b8e2b), [`b5acfcd`](https://github.com/mastra-ai/mastra/commit/b5acfcdff695b5c3f42512e4939b3b0eed71ac44), [`aa67776`](https://github.com/mastra-ai/mastra/commit/aa6777693de4d78758e8c4f57e5592fe10bb0b03), [`f611832`](https://github.com/mastra-ai/mastra/commit/f611832d661439f6b2aada795dcc16efdc2b12c3), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`0f8a26f`](https://github.com/mastra-ai/mastra/commit/0f8a26f9112f5946b3c5a3152e79003daaa4cdde), [`b4fdcf5`](https://github.com/mastra-ai/mastra/commit/b4fdcf59a5df1baeb0c4683bb1e6e0175a37df6d), [`944d4bc`](https://github.com/mastra-ai/mastra/commit/944d4bcb13c98c326f326b5a9d870b8a613bf4f5), [`944d4bc`](https://github.com/mastra-ai/mastra/commit/944d4bcb13c98c326f326b5a9d870b8a613bf4f5), [`a5d56cd`](https://github.com/mastra-ai/mastra/commit/a5d56cd4aaec46f84a1217ab2dd62375b6b5e354), [`c351978`](https://github.com/mastra-ai/mastra/commit/c3519781275689a562e9347121b6316c909c5cdb), [`f9feb98`](https://github.com/mastra-ai/mastra/commit/f9feb98ba33a362ace4db6ad8ec6ac01ca933ca5), [`33d1dc2`](https://github.com/mastra-ai/mastra/commit/33d1dc21107c402d244b3ac372d309e0d8e73199), [`8ad7773`](https://github.com/mastra-ai/mastra/commit/8ad7773cd4f50dd344f047547074607f5bb81ff6), [`a7c4069`](https://github.com/mastra-ai/mastra/commit/a7c4069df2d7207a74916e2ced5cc35dc42bf3b6)]:
  - @mastra/core@1.83.0-alpha.0
  - @mastra/mcp@2.9.0-alpha.0

## 1.3.1

### Patch Changes

- Agents can now continue a task as soon as an end user connects a provider. ([#29210](https://github.com/mastra-ai/mastra/pull/29210))

  - **`request_connection` waits for the connection:** inside an agent run, the tool pauses the run while the connect prompt is shown. The chat UI resumes the tool once the connection settles. The tool then checks the platform and returns the prompt with a `message`, and the agent continues from that tool result. No chat message is involved. On success the message reads like `"Linear connected successfully."`. On failure the result also carries an `error` with the reason the user saw, such as a closed authorization window or a reached connection limit, so the agent can explain what went wrong. The platform state wins: a reported failure is ignored if the connection is actually active. The run only pauses when the agent names one specific provider that isn't connected. If the provider is omitted, unknown, or already connected, or the tool runs outside an agent, the tool returns the prompt right away as before.

  ```ts
  // Resume data a chat UI passes back once the user's connection settles
  const connected: ConnectPromptResume = { provider: 'linear', status: 'active' };
  const failed: ConnectPromptResume = {
    provider: 'linear',
    status: 'failed',
    error: 'The authorization window was closed.',
  };
  await agent.resumeStream(connected, { runId, toolCallId });
  ```

  - **New tools show up right away:** a connect or disconnect through `userConnectRoutes()` refreshes the cached tool list on the next resolution. Before, the change could take up to 30 seconds to appear.

- Updated dependencies [[`47a6cd8`](https://github.com/mastra-ai/mastra/commit/47a6cd82e5261f56e6eb181b252cda09c3fa4966), [`0a553f0`](https://github.com/mastra-ai/mastra/commit/0a553f0f6ff4150fa5d9897b53824a647f7ddd1e), [`7c242c5`](https://github.com/mastra-ai/mastra/commit/7c242c55c565e9c447ab74a6f529612f0030f061), [`99ca92b`](https://github.com/mastra-ai/mastra/commit/99ca92b60272063a5cb978628e5d286f86c37d4d), [`4d3ebbd`](https://github.com/mastra-ai/mastra/commit/4d3ebbd304509acb118f319e8467fc932079e715), [`96853ee`](https://github.com/mastra-ai/mastra/commit/96853ee84f5060710339ef672d302ae139674443), [`9e1f7df`](https://github.com/mastra-ai/mastra/commit/9e1f7df61216f9b21a044acb7dd2498af60f1a5f), [`2d01b00`](https://github.com/mastra-ai/mastra/commit/2d01b00f0d5a74c731de46ab15358ccdc1649b59), [`4253a7d`](https://github.com/mastra-ai/mastra/commit/4253a7d27900a7f7f703fda33856c7becad68934), [`8751dd7`](https://github.com/mastra-ai/mastra/commit/8751dd7f56eefe40d8ce57b6d44df415cadbda4f), [`a4d1537`](https://github.com/mastra-ai/mastra/commit/a4d1537e8bac1d3634059bdbc843d787f1ac91f2), [`5a37eef`](https://github.com/mastra-ai/mastra/commit/5a37eefdafb239ccc6514018113f3fb1a025ce9b), [`fcf50d9`](https://github.com/mastra-ai/mastra/commit/fcf50d9cc1c16d265724700b1aed3435c63c3072), [`41dc481`](https://github.com/mastra-ai/mastra/commit/41dc481f1b3509ec6c2a06e63caaa4f630cafa80), [`500edeb`](https://github.com/mastra-ai/mastra/commit/500edeb84e7ec665b5af26e99fced33cf3c85bfd), [`76d8c88`](https://github.com/mastra-ai/mastra/commit/76d8c88c20d540c94c9955c133a1c664b1a05369), [`8bea966`](https://github.com/mastra-ai/mastra/commit/8bea9662c5d89c248c7311fc6cca6523d552af5d), [`682e8f3`](https://github.com/mastra-ai/mastra/commit/682e8f3e44473a5b1f608d1c4ae3a5b8fa46b563), [`0a553f0`](https://github.com/mastra-ai/mastra/commit/0a553f0f6ff4150fa5d9897b53824a647f7ddd1e), [`01524b2`](https://github.com/mastra-ai/mastra/commit/01524b22db5adb7dfdfe4950190918202338d9bd), [`697ea99`](https://github.com/mastra-ai/mastra/commit/697ea99ae93f6dae203cab0f059bc5f9d8316c1e), [`01524b2`](https://github.com/mastra-ai/mastra/commit/01524b22db5adb7dfdfe4950190918202338d9bd), [`c17855e`](https://github.com/mastra-ai/mastra/commit/c17855e2bf21fa9dc71e2a8c77a2f622695b634b), [`f3265d8`](https://github.com/mastra-ai/mastra/commit/f3265d856d8834a5712e732fab5f81c367052b7a), [`cbe76c0`](https://github.com/mastra-ai/mastra/commit/cbe76c0d76e5543866f918fd41041c4d73a1a172), [`f21823d`](https://github.com/mastra-ai/mastra/commit/f21823d20466cab4afb42e401aa33be5561993cf), [`f21823d`](https://github.com/mastra-ai/mastra/commit/f21823d20466cab4afb42e401aa33be5561993cf), [`f51fad8`](https://github.com/mastra-ai/mastra/commit/f51fad8a054b382e00370c3eecc4a40c6e58d8f6), [`7ad1918`](https://github.com/mastra-ai/mastra/commit/7ad1918a72a1961bbcbd23b4a615ecd7943e98ab), [`f3265d8`](https://github.com/mastra-ai/mastra/commit/f3265d856d8834a5712e732fab5f81c367052b7a), [`01524b2`](https://github.com/mastra-ai/mastra/commit/01524b22db5adb7dfdfe4950190918202338d9bd), [`01524b2`](https://github.com/mastra-ai/mastra/commit/01524b22db5adb7dfdfe4950190918202338d9bd), [`f21823d`](https://github.com/mastra-ai/mastra/commit/f21823d20466cab4afb42e401aa33be5561993cf), [`234d7a3`](https://github.com/mastra-ai/mastra/commit/234d7a3ee6b84d9f7481649b137aea9f66ce8dae), [`19ca27a`](https://github.com/mastra-ai/mastra/commit/19ca27a666fb68cd309eace86cb488166858713f), [`234d7a3`](https://github.com/mastra-ai/mastra/commit/234d7a3ee6b84d9f7481649b137aea9f66ce8dae), [`234d7a3`](https://github.com/mastra-ai/mastra/commit/234d7a3ee6b84d9f7481649b137aea9f66ce8dae), [`d67a35d`](https://github.com/mastra-ai/mastra/commit/d67a35d034d9b5d5a345a083eb8acafcd57cf01a), [`f21823d`](https://github.com/mastra-ai/mastra/commit/f21823d20466cab4afb42e401aa33be5561993cf), [`ba50b06`](https://github.com/mastra-ai/mastra/commit/ba50b064243c9e8c389968c14e734af95f7cac76), [`f3265d8`](https://github.com/mastra-ai/mastra/commit/f3265d856d8834a5712e732fab5f81c367052b7a), [`f21823d`](https://github.com/mastra-ai/mastra/commit/f21823d20466cab4afb42e401aa33be5561993cf), [`f21823d`](https://github.com/mastra-ai/mastra/commit/f21823d20466cab4afb42e401aa33be5561993cf), [`4d2dbf5`](https://github.com/mastra-ai/mastra/commit/4d2dbf509e2394361cf96aa9a001ce8758782dfc), [`4d2dbf5`](https://github.com/mastra-ai/mastra/commit/4d2dbf509e2394361cf96aa9a001ce8758782dfc), [`6f384d6`](https://github.com/mastra-ai/mastra/commit/6f384d6e068b63f69bdd905fda0d4df2cf00e8f4), [`eddb060`](https://github.com/mastra-ai/mastra/commit/eddb0605db3f0be107e5ea392c7a407675303185), [`3015ac8`](https://github.com/mastra-ai/mastra/commit/3015ac82d0cb06e1f2332dba9376de842bfe517e), [`eddb060`](https://github.com/mastra-ai/mastra/commit/eddb0605db3f0be107e5ea392c7a407675303185), [`76d8c88`](https://github.com/mastra-ai/mastra/commit/76d8c88c20d540c94c9955c133a1c664b1a05369), [`db9a817`](https://github.com/mastra-ai/mastra/commit/db9a81797fe0aa11c38326ed2d217624b0c76521), [`b623db8`](https://github.com/mastra-ai/mastra/commit/b623db8204d097b87531733200975075be60e203), [`61d08dd`](https://github.com/mastra-ai/mastra/commit/61d08dd6302bc892f0c7b81705e1b7064b466462), [`49e59f2`](https://github.com/mastra-ai/mastra/commit/49e59f251e45de082262e3892b599f48c1ddb413), [`c7d27f6`](https://github.com/mastra-ai/mastra/commit/c7d27f650bc336af4b1a3ff3ff8346482cc79af9), [`fa0d2b4`](https://github.com/mastra-ai/mastra/commit/fa0d2b4da23cb276cf74c723d4f588dddd0cd23c), [`2d01b00`](https://github.com/mastra-ai/mastra/commit/2d01b00f0d5a74c731de46ab15358ccdc1649b59), [`4168b42`](https://github.com/mastra-ai/mastra/commit/4168b42f0d810c40e077ceac9e252d03b657a9c9), [`0900c20`](https://github.com/mastra-ai/mastra/commit/0900c20592db49a330f467eff5c119212f26603d), [`642c62f`](https://github.com/mastra-ai/mastra/commit/642c62fee331eab32abc24d9af85f05221b5fe5e), [`49d3efd`](https://github.com/mastra-ai/mastra/commit/49d3efd65c8f43675eb058e6328c502598eaacb6), [`b3b2cd2`](https://github.com/mastra-ai/mastra/commit/b3b2cd292a314ed4b422dd055f8d1580c781860a), [`e6b6811`](https://github.com/mastra-ai/mastra/commit/e6b6811a956c8823dc40007c10781b514aa8b68d), [`cd6088d`](https://github.com/mastra-ai/mastra/commit/cd6088d0d69a4c22f788d833ace45bf69da35b3a), [`ebf8a9a`](https://github.com/mastra-ai/mastra/commit/ebf8a9a1370105fd6bcc5706711203236a1993ff), [`5f337d4`](https://github.com/mastra-ai/mastra/commit/5f337d4423bf4a923d54ea2cd2de142d8f8b6fa6), [`99ca92b`](https://github.com/mastra-ai/mastra/commit/99ca92b60272063a5cb978628e5d286f86c37d4d), [`96b1bfb`](https://github.com/mastra-ai/mastra/commit/96b1bfbf5051cfdd7f00c7f62a04f2d938be2bec), [`ead7272`](https://github.com/mastra-ai/mastra/commit/ead727266d200b9321482ef9057aa2cdf0e63b77)]:
  - @mastra/core@1.82.0
  - @mastra/slack@1.8.1
  - @mastra/telegram@0.2.5
  - @mastra/mcp@2.8.0
  - @mastra/discord@1.3.3
  - @mastra/teams@0.1.4

## 1.3.1-alpha.1

### Patch Changes

- Updated dependencies [[`47a6cd8`](https://github.com/mastra-ai/mastra/commit/47a6cd82e5261f56e6eb181b252cda09c3fa4966), [`9e1f7df`](https://github.com/mastra-ai/mastra/commit/9e1f7df61216f9b21a044acb7dd2498af60f1a5f), [`2d01b00`](https://github.com/mastra-ai/mastra/commit/2d01b00f0d5a74c731de46ab15358ccdc1649b59), [`fcf50d9`](https://github.com/mastra-ai/mastra/commit/fcf50d9cc1c16d265724700b1aed3435c63c3072), [`01524b2`](https://github.com/mastra-ai/mastra/commit/01524b22db5adb7dfdfe4950190918202338d9bd), [`01524b2`](https://github.com/mastra-ai/mastra/commit/01524b22db5adb7dfdfe4950190918202338d9bd), [`c17855e`](https://github.com/mastra-ai/mastra/commit/c17855e2bf21fa9dc71e2a8c77a2f622695b634b), [`f3265d8`](https://github.com/mastra-ai/mastra/commit/f3265d856d8834a5712e732fab5f81c367052b7a), [`f51fad8`](https://github.com/mastra-ai/mastra/commit/f51fad8a054b382e00370c3eecc4a40c6e58d8f6), [`7ad1918`](https://github.com/mastra-ai/mastra/commit/7ad1918a72a1961bbcbd23b4a615ecd7943e98ab), [`f3265d8`](https://github.com/mastra-ai/mastra/commit/f3265d856d8834a5712e732fab5f81c367052b7a), [`01524b2`](https://github.com/mastra-ai/mastra/commit/01524b22db5adb7dfdfe4950190918202338d9bd), [`01524b2`](https://github.com/mastra-ai/mastra/commit/01524b22db5adb7dfdfe4950190918202338d9bd), [`234d7a3`](https://github.com/mastra-ai/mastra/commit/234d7a3ee6b84d9f7481649b137aea9f66ce8dae), [`19ca27a`](https://github.com/mastra-ai/mastra/commit/19ca27a666fb68cd309eace86cb488166858713f), [`234d7a3`](https://github.com/mastra-ai/mastra/commit/234d7a3ee6b84d9f7481649b137aea9f66ce8dae), [`234d7a3`](https://github.com/mastra-ai/mastra/commit/234d7a3ee6b84d9f7481649b137aea9f66ce8dae), [`d67a35d`](https://github.com/mastra-ai/mastra/commit/d67a35d034d9b5d5a345a083eb8acafcd57cf01a), [`ba50b06`](https://github.com/mastra-ai/mastra/commit/ba50b064243c9e8c389968c14e734af95f7cac76), [`f3265d8`](https://github.com/mastra-ai/mastra/commit/f3265d856d8834a5712e732fab5f81c367052b7a), [`4d2dbf5`](https://github.com/mastra-ai/mastra/commit/4d2dbf509e2394361cf96aa9a001ce8758782dfc), [`4d2dbf5`](https://github.com/mastra-ai/mastra/commit/4d2dbf509e2394361cf96aa9a001ce8758782dfc), [`3015ac8`](https://github.com/mastra-ai/mastra/commit/3015ac82d0cb06e1f2332dba9376de842bfe517e), [`db9a817`](https://github.com/mastra-ai/mastra/commit/db9a81797fe0aa11c38326ed2d217624b0c76521), [`61d08dd`](https://github.com/mastra-ai/mastra/commit/61d08dd6302bc892f0c7b81705e1b7064b466462), [`2d01b00`](https://github.com/mastra-ai/mastra/commit/2d01b00f0d5a74c731de46ab15358ccdc1649b59), [`e6b6811`](https://github.com/mastra-ai/mastra/commit/e6b6811a956c8823dc40007c10781b514aa8b68d), [`cd6088d`](https://github.com/mastra-ai/mastra/commit/cd6088d0d69a4c22f788d833ace45bf69da35b3a), [`ead7272`](https://github.com/mastra-ai/mastra/commit/ead727266d200b9321482ef9057aa2cdf0e63b77)]:
  - @mastra/core@1.82.0-alpha.3
  - @mastra/slack@1.8.1-alpha.0
  - @mastra/telegram@0.2.5-alpha.0
  - @mastra/mcp@2.8.0-alpha.2
  - @mastra/discord@1.3.3-alpha.0
  - @mastra/teams@0.1.4-alpha.0

## 1.3.1-alpha.0

### Patch Changes

- Updated dependencies [[`0a553f0`](https://github.com/mastra-ai/mastra/commit/0a553f0f6ff4150fa5d9897b53824a647f7ddd1e), [`99ca92b`](https://github.com/mastra-ai/mastra/commit/99ca92b60272063a5cb978628e5d286f86c37d4d), [`4d3ebbd`](https://github.com/mastra-ai/mastra/commit/4d3ebbd304509acb118f319e8467fc932079e715), [`a4d1537`](https://github.com/mastra-ai/mastra/commit/a4d1537e8bac1d3634059bdbc843d787f1ac91f2), [`5a37eef`](https://github.com/mastra-ai/mastra/commit/5a37eefdafb239ccc6514018113f3fb1a025ce9b), [`41dc481`](https://github.com/mastra-ai/mastra/commit/41dc481f1b3509ec6c2a06e63caaa4f630cafa80), [`500edeb`](https://github.com/mastra-ai/mastra/commit/500edeb84e7ec665b5af26e99fced33cf3c85bfd), [`8bea966`](https://github.com/mastra-ai/mastra/commit/8bea9662c5d89c248c7311fc6cca6523d552af5d), [`0a553f0`](https://github.com/mastra-ai/mastra/commit/0a553f0f6ff4150fa5d9897b53824a647f7ddd1e), [`697ea99`](https://github.com/mastra-ai/mastra/commit/697ea99ae93f6dae203cab0f059bc5f9d8316c1e), [`cbe76c0`](https://github.com/mastra-ai/mastra/commit/cbe76c0d76e5543866f918fd41041c4d73a1a172), [`eddb060`](https://github.com/mastra-ai/mastra/commit/eddb0605db3f0be107e5ea392c7a407675303185), [`eddb060`](https://github.com/mastra-ai/mastra/commit/eddb0605db3f0be107e5ea392c7a407675303185), [`49e59f2`](https://github.com/mastra-ai/mastra/commit/49e59f251e45de082262e3892b599f48c1ddb413), [`b3b2cd2`](https://github.com/mastra-ai/mastra/commit/b3b2cd292a314ed4b422dd055f8d1580c781860a), [`99ca92b`](https://github.com/mastra-ai/mastra/commit/99ca92b60272063a5cb978628e5d286f86c37d4d)]:
  - @mastra/core@1.82.0-alpha.0
  - @mastra/mcp@2.8.0-alpha.0

## 1.3.0

### Minor Changes

- Added a Microsoft Excel toolset with 27 tools for drive discovery, workbook files, worksheets, ranges, tables, names, charts, and search. ([#26283](https://github.com/mastra-ai/mastra/pull/26283))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const excelAgent = new Agent({
    id: 'excel-agent',
    name: 'Excel agent',
    instructions: 'Use the connected Microsoft Excel tools to manage workbooks.',
    model: 'openai/gpt-5-mini',
    tools: tools({ providers: ['microsoft-excel'] }),
  });
  ```

- Added a Microsoft Word toolset with 18 tools for drive discovery, document creation, copying, updating, deletion, moving, sharing, and export. ([#26282](https://github.com/mastra-ai/mastra/pull/26282))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const wordAgent = new Agent({
    id: 'word-agent',
    name: 'Word agent',
    instructions: 'Use the connected Microsoft Word tools to manage documents.',
    model: 'openai/gpt-5-mini',
    tools: tools({ providers: ['microsoft-word'] }),
  });
  ```

- Added a Microsoft Outlook toolset with 30 tools for messages, replies, drafts, attachments, mail folders, calendars, and events. ([#26281](https://github.com/mastra-ai/mastra/pull/26281))

  ```ts
  import { tools } from '@mastra/connect';

  const outlookTools = await tools({ providers: ['outlook'] })();
  const inbox = await outlookTools.outlook_list_messages.execute({ folderId: 'inbox', limit: 10 });
  ```

- Added a SharePoint Online toolset with 53 tools for sites, lists, list items, columns, content types, pages, permissions, drives, and drive items with binary content download. ([#26284](https://github.com/mastra-ai/mastra/pull/26284))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const sharepointAgent = new Agent({
    id: 'sharepoint-agent',
    name: 'SharePoint agent',
    instructions: 'Use the connected SharePoint Online tools to manage sites and lists.',
    model: 'openai/gpt-5-mini',
    tools: tools({ providers: ['sharepoint-online'] }),
  });
  ```

### Patch Changes

- Fixed provider generation so aliased integration templates can be discovered and added with `add-provider`. ([#26282](https://github.com/mastra-ai/mastra/pull/26282))

- Fixed delegated Microsoft Word, Excel, and PowerPoint drive discovery so `get-user-drive` defaults to the connected user's OneDrive, while regenerated tools retain supported request and UUID behavior. ([#26282](https://github.com/mastra-ai/mastra/pull/26282))

- Fixed two problems in provider tool requests. Next-page links that already carry a query string are now merged with the tool's own parameters instead of getting a second `?` appended, which had broken page 2 of some paginated lists. Provider errors that send an empty message but a nested error code (for example Microsoft Graph's `UnknownError`) now include that code in the error message instead of only the HTTP status. See [#26283](https://github.com/mastra-ai/mastra/pull/26283). ([#26283](https://github.com/mastra-ai/mastra/pull/26283))

- Updated dependencies [[`1b8b0ac`](https://github.com/mastra-ai/mastra/commit/1b8b0ac10e134e33b292f350f519c1d200288525), [`278ecce`](https://github.com/mastra-ai/mastra/commit/278ecceb2d4f0200fb9b8a8d6e9f6cfcd39ac3ff), [`1477aad`](https://github.com/mastra-ai/mastra/commit/1477aaddf9f0086aebf7c113cb6435353416aad3), [`9f03685`](https://github.com/mastra-ai/mastra/commit/9f0368570677b9c36285e4512d0fc3f136594f74), [`fcfb773`](https://github.com/mastra-ai/mastra/commit/fcfb773428c7ded1188414ba9faa01df3fa8ccc3), [`4c56da4`](https://github.com/mastra-ai/mastra/commit/4c56da456f13d104adfb5bb69ed0937a8c1ba59a), [`dfc1bc6`](https://github.com/mastra-ai/mastra/commit/dfc1bc68646d4948e28aef9faa2a3d3ccfa96de5), [`7b3f759`](https://github.com/mastra-ai/mastra/commit/7b3f759e080364820f785ed6c6b422db1a4a6366), [`cf4c4b6`](https://github.com/mastra-ai/mastra/commit/cf4c4b6e8b66b13696c9217f62aa42f38a9b873c), [`e57fc08`](https://github.com/mastra-ai/mastra/commit/e57fc08fd839a1683115a247fefb4bb40ff0e451), [`780ef82`](https://github.com/mastra-ai/mastra/commit/780ef82390d0d403af68810f19cdd4357c02265c), [`1497362`](https://github.com/mastra-ai/mastra/commit/14973622f25aea84ff2fa7186214ca1262f9f6b3), [`52265cb`](https://github.com/mastra-ai/mastra/commit/52265cba91aecebdcc45b2d95ef7b18b6d738d8b), [`280fb9d`](https://github.com/mastra-ai/mastra/commit/280fb9d75e09a408783230e45dc287ba389952d5), [`253aa55`](https://github.com/mastra-ai/mastra/commit/253aa55d8ef301a2ebae6ae83352d0f89c57d0bd), [`3ee0f7b`](https://github.com/mastra-ai/mastra/commit/3ee0f7bddde204dc87e0e2351a750d54428ef70c), [`f548c12`](https://github.com/mastra-ai/mastra/commit/f548c12cfbb69526a785ca69bd88bb0553a9f047), [`3d8cc6a`](https://github.com/mastra-ai/mastra/commit/3d8cc6a05bb2eec5f445a17758e829cc46758109), [`7691115`](https://github.com/mastra-ai/mastra/commit/7691115f9dbe3dae8909af435db8799c1efcae3d), [`b79e61a`](https://github.com/mastra-ai/mastra/commit/b79e61a92d0982ba2daa25629576656d211753f8), [`9e36f35`](https://github.com/mastra-ai/mastra/commit/9e36f359105f3563710fcb1ed3c0bd7ca6cc8d17), [`292dd6c`](https://github.com/mastra-ai/mastra/commit/292dd6cd973f5821f943eb01ad081eefcb1285af), [`e80dd64`](https://github.com/mastra-ai/mastra/commit/e80dd64c83b89fb4c320ce5584ad047a73ea6044), [`5ea837f`](https://github.com/mastra-ai/mastra/commit/5ea837f6abfe095e9d9ec57059bd331ec91325aa), [`ba8b955`](https://github.com/mastra-ai/mastra/commit/ba8b955b1ad6022089feec253c111035e9e7b9b6), [`db7306f`](https://github.com/mastra-ai/mastra/commit/db7306fc1710942cc421e651121569ac8be804fe), [`c5527a3`](https://github.com/mastra-ai/mastra/commit/c5527a38db8e91e4f6a3f01d8ad3c5183cc96606), [`80f2f21`](https://github.com/mastra-ai/mastra/commit/80f2f21133688844e34110da5c8f27b4ee37fb63), [`5480e7b`](https://github.com/mastra-ai/mastra/commit/5480e7b7caa5d8f8018d22f79e36a9a19697af4b), [`d4cd4cd`](https://github.com/mastra-ai/mastra/commit/d4cd4cde06300a2ceb79b9e1d32c053e33bbfe50), [`744aaab`](https://github.com/mastra-ai/mastra/commit/744aaab6ceebe03829e8851d6ac95dca671edd2b), [`5b7f85e`](https://github.com/mastra-ai/mastra/commit/5b7f85e1ab2cfe72dd5aa820e8a61d7c9ab64041), [`91428b2`](https://github.com/mastra-ai/mastra/commit/91428b2f43199db6901d9dc3fa0a17e50f482507), [`6a18fc5`](https://github.com/mastra-ai/mastra/commit/6a18fc50948f583ae6190a60a81164a8f02042ff), [`f145b78`](https://github.com/mastra-ai/mastra/commit/f145b788c18849b0ca562d09a61e399fe93d146d), [`fbd5957`](https://github.com/mastra-ai/mastra/commit/fbd5957959481ffc030faa3ab2e3df35e085bc2d), [`1048bd6`](https://github.com/mastra-ai/mastra/commit/1048bd6ece52b07307e5835b85f211edc1dc2990), [`e30d29b`](https://github.com/mastra-ai/mastra/commit/e30d29bb8f88d94a3d513cbdd7a4f567e7a97254), [`1607791`](https://github.com/mastra-ai/mastra/commit/1607791e919cd48dcdb0702dd33ffd7d30c30441), [`d6a6568`](https://github.com/mastra-ai/mastra/commit/d6a65687c4662d20236534ad1b263b40e771e02f), [`f3e1356`](https://github.com/mastra-ai/mastra/commit/f3e1356e60230badc2c3288b60cd2cf6a0587db5), [`1a2ff7f`](https://github.com/mastra-ai/mastra/commit/1a2ff7ff01230ad398e136d395f20d437ff37560), [`39edcee`](https://github.com/mastra-ai/mastra/commit/39edceea4f109db8cc02897e6e8ff5350aa9aec5), [`ea26a4b`](https://github.com/mastra-ai/mastra/commit/ea26a4b1cc7cdd25f47dc3b798627194755616ac), [`0443fd5`](https://github.com/mastra-ai/mastra/commit/0443fd5137071cc64b0d2730d57bfb9398527410), [`6a2b35f`](https://github.com/mastra-ai/mastra/commit/6a2b35fd4bc81071b0b6be755a9e3ec0b317db18), [`1966af4`](https://github.com/mastra-ai/mastra/commit/1966af4a622641b9172141a988aff5922f7221b0), [`49080fa`](https://github.com/mastra-ai/mastra/commit/49080fabe7a86b7fac94cdab2596b2d2b320e189), [`76f4110`](https://github.com/mastra-ai/mastra/commit/76f4110887dd6d28f1bb07c4360992ef53303a01), [`14290e1`](https://github.com/mastra-ai/mastra/commit/14290e18078712a02270ac45e50f49806624c4ce), [`b89557e`](https://github.com/mastra-ai/mastra/commit/b89557e0cc0db19922e391eff817505e36684ff9), [`69c79cf`](https://github.com/mastra-ai/mastra/commit/69c79cf07b6fc1ffe6f2f547729f1cb05bd54eca), [`422910c`](https://github.com/mastra-ai/mastra/commit/422910cb67758776ebe7403a3b0680f4ae5378e2), [`2b05803`](https://github.com/mastra-ai/mastra/commit/2b05803437af081cc4fdea2d81e3980b5f52d897), [`8b781d0`](https://github.com/mastra-ai/mastra/commit/8b781d0308eec018e84b59809cc24b2953300300), [`299d4e3`](https://github.com/mastra-ai/mastra/commit/299d4e3d2887b1525abff64bad61a67425ae6a0d), [`c0918c0`](https://github.com/mastra-ai/mastra/commit/c0918c01b337947eeb54d5d1b3ab9ed0719bb4b7), [`690bd1b`](https://github.com/mastra-ai/mastra/commit/690bd1baee178d56a75994549c318e0089debdee), [`930f604`](https://github.com/mastra-ai/mastra/commit/930f604c30de2eb7fc94437e4208d0a2ec8dee58), [`f5136e5`](https://github.com/mastra-ai/mastra/commit/f5136e56c468be0b9ee623983f174366edb7573e), [`81cf36f`](https://github.com/mastra-ai/mastra/commit/81cf36f60d69a090bcd34e1eb53bad2786f193fa), [`6deb7c0`](https://github.com/mastra-ai/mastra/commit/6deb7c0a1e613d19a979e255a906c07b11f7338d), [`e77a7d9`](https://github.com/mastra-ai/mastra/commit/e77a7d910b7943368b4df6688e7645fffb6a8891), [`d102756`](https://github.com/mastra-ai/mastra/commit/d102756c708797722d95ee73ab11ba614f2f9ec8), [`80f2f21`](https://github.com/mastra-ai/mastra/commit/80f2f21133688844e34110da5c8f27b4ee37fb63), [`e9fc83e`](https://github.com/mastra-ai/mastra/commit/e9fc83e5d4427f49af147aec86eb3f7fcb6fb8ee), [`7d3dd2b`](https://github.com/mastra-ai/mastra/commit/7d3dd2b07b47d8cc5c52ccb97054e85ebed1619a), [`d9e26f4`](https://github.com/mastra-ai/mastra/commit/d9e26f485d2658a9dc84c0f20804e9a89a57d3a0)]:
  - @mastra/core@1.81.0
  - @mastra/mcp@2.7.0

## 1.3.0-alpha.1

### Minor Changes

- Added a Microsoft Excel toolset with 27 tools for drive discovery, workbook files, worksheets, ranges, tables, names, charts, and search. ([#26283](https://github.com/mastra-ai/mastra/pull/26283))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const excelAgent = new Agent({
    id: 'excel-agent',
    name: 'Excel agent',
    instructions: 'Use the connected Microsoft Excel tools to manage workbooks.',
    model: 'openai/gpt-5-mini',
    tools: tools({ providers: ['microsoft-excel'] }),
  });
  ```

- Added a SharePoint Online toolset with 53 tools for sites, lists, list items, columns, content types, pages, permissions, drives, and drive items with binary content download. ([#26284](https://github.com/mastra-ai/mastra/pull/26284))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const sharepointAgent = new Agent({
    id: 'sharepoint-agent',
    name: 'SharePoint agent',
    instructions: 'Use the connected SharePoint Online tools to manage sites and lists.',
    model: 'openai/gpt-5-mini',
    tools: tools({ providers: ['sharepoint-online'] }),
  });
  ```

### Patch Changes

- Fixed two problems in provider tool requests. Next-page links that already carry a query string are now merged with the tool's own parameters instead of getting a second `?` appended, which had broken page 2 of some paginated lists. Provider errors that send an empty message but a nested error code (for example Microsoft Graph's `UnknownError`) now include that code in the error message instead of only the HTTP status. See [#26283](https://github.com/mastra-ai/mastra/pull/26283). ([#26283](https://github.com/mastra-ai/mastra/pull/26283))

- Updated dependencies [[`278ecce`](https://github.com/mastra-ai/mastra/commit/278ecceb2d4f0200fb9b8a8d6e9f6cfcd39ac3ff), [`fcfb773`](https://github.com/mastra-ai/mastra/commit/fcfb773428c7ded1188414ba9faa01df3fa8ccc3), [`4c56da4`](https://github.com/mastra-ai/mastra/commit/4c56da456f13d104adfb5bb69ed0937a8c1ba59a), [`7b3f759`](https://github.com/mastra-ai/mastra/commit/7b3f759e080364820f785ed6c6b422db1a4a6366), [`cf4c4b6`](https://github.com/mastra-ai/mastra/commit/cf4c4b6e8b66b13696c9217f62aa42f38a9b873c), [`e57fc08`](https://github.com/mastra-ai/mastra/commit/e57fc08fd839a1683115a247fefb4bb40ff0e451), [`52265cb`](https://github.com/mastra-ai/mastra/commit/52265cba91aecebdcc45b2d95ef7b18b6d738d8b), [`3ee0f7b`](https://github.com/mastra-ai/mastra/commit/3ee0f7bddde204dc87e0e2351a750d54428ef70c), [`f548c12`](https://github.com/mastra-ai/mastra/commit/f548c12cfbb69526a785ca69bd88bb0553a9f047), [`b79e61a`](https://github.com/mastra-ai/mastra/commit/b79e61a92d0982ba2daa25629576656d211753f8), [`292dd6c`](https://github.com/mastra-ai/mastra/commit/292dd6cd973f5821f943eb01ad081eefcb1285af), [`e80dd64`](https://github.com/mastra-ai/mastra/commit/e80dd64c83b89fb4c320ce5584ad047a73ea6044), [`ba8b955`](https://github.com/mastra-ai/mastra/commit/ba8b955b1ad6022089feec253c111035e9e7b9b6), [`db7306f`](https://github.com/mastra-ai/mastra/commit/db7306fc1710942cc421e651121569ac8be804fe), [`80f2f21`](https://github.com/mastra-ai/mastra/commit/80f2f21133688844e34110da5c8f27b4ee37fb63), [`5480e7b`](https://github.com/mastra-ai/mastra/commit/5480e7b7caa5d8f8018d22f79e36a9a19697af4b), [`d4cd4cd`](https://github.com/mastra-ai/mastra/commit/d4cd4cde06300a2ceb79b9e1d32c053e33bbfe50), [`744aaab`](https://github.com/mastra-ai/mastra/commit/744aaab6ceebe03829e8851d6ac95dca671edd2b), [`91428b2`](https://github.com/mastra-ai/mastra/commit/91428b2f43199db6901d9dc3fa0a17e50f482507), [`fbd5957`](https://github.com/mastra-ai/mastra/commit/fbd5957959481ffc030faa3ab2e3df35e085bc2d), [`e30d29b`](https://github.com/mastra-ai/mastra/commit/e30d29bb8f88d94a3d513cbdd7a4f567e7a97254), [`39edcee`](https://github.com/mastra-ai/mastra/commit/39edceea4f109db8cc02897e6e8ff5350aa9aec5), [`ea26a4b`](https://github.com/mastra-ai/mastra/commit/ea26a4b1cc7cdd25f47dc3b798627194755616ac), [`0443fd5`](https://github.com/mastra-ai/mastra/commit/0443fd5137071cc64b0d2730d57bfb9398527410), [`6a2b35f`](https://github.com/mastra-ai/mastra/commit/6a2b35fd4bc81071b0b6be755a9e3ec0b317db18), [`1966af4`](https://github.com/mastra-ai/mastra/commit/1966af4a622641b9172141a988aff5922f7221b0), [`49080fa`](https://github.com/mastra-ai/mastra/commit/49080fabe7a86b7fac94cdab2596b2d2b320e189), [`76f4110`](https://github.com/mastra-ai/mastra/commit/76f4110887dd6d28f1bb07c4360992ef53303a01), [`14290e1`](https://github.com/mastra-ai/mastra/commit/14290e18078712a02270ac45e50f49806624c4ce), [`b89557e`](https://github.com/mastra-ai/mastra/commit/b89557e0cc0db19922e391eff817505e36684ff9), [`69c79cf`](https://github.com/mastra-ai/mastra/commit/69c79cf07b6fc1ffe6f2f547729f1cb05bd54eca), [`2b05803`](https://github.com/mastra-ai/mastra/commit/2b05803437af081cc4fdea2d81e3980b5f52d897), [`8b781d0`](https://github.com/mastra-ai/mastra/commit/8b781d0308eec018e84b59809cc24b2953300300), [`c0918c0`](https://github.com/mastra-ai/mastra/commit/c0918c01b337947eeb54d5d1b3ab9ed0719bb4b7), [`690bd1b`](https://github.com/mastra-ai/mastra/commit/690bd1baee178d56a75994549c318e0089debdee), [`930f604`](https://github.com/mastra-ai/mastra/commit/930f604c30de2eb7fc94437e4208d0a2ec8dee58), [`e77a7d9`](https://github.com/mastra-ai/mastra/commit/e77a7d910b7943368b4df6688e7645fffb6a8891), [`d102756`](https://github.com/mastra-ai/mastra/commit/d102756c708797722d95ee73ab11ba614f2f9ec8), [`80f2f21`](https://github.com/mastra-ai/mastra/commit/80f2f21133688844e34110da5c8f27b4ee37fb63), [`e9fc83e`](https://github.com/mastra-ai/mastra/commit/e9fc83e5d4427f49af147aec86eb3f7fcb6fb8ee), [`7d3dd2b`](https://github.com/mastra-ai/mastra/commit/7d3dd2b07b47d8cc5c52ccb97054e85ebed1619a), [`d9e26f4`](https://github.com/mastra-ai/mastra/commit/d9e26f485d2658a9dc84c0f20804e9a89a57d3a0)]:
  - @mastra/core@1.81.0-alpha.2
  - @mastra/mcp@2.7.0-alpha.0

## 1.3.0-alpha.0

### Minor Changes

- Added a Microsoft Word toolset with 18 tools for drive discovery, document creation, copying, updating, deletion, moving, sharing, and export. ([#26282](https://github.com/mastra-ai/mastra/pull/26282))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const wordAgent = new Agent({
    id: 'word-agent',
    name: 'Word agent',
    instructions: 'Use the connected Microsoft Word tools to manage documents.',
    model: 'openai/gpt-5-mini',
    tools: tools({ providers: ['microsoft-word'] }),
  });
  ```

- Added a Microsoft Outlook toolset with 30 tools for messages, replies, drafts, attachments, mail folders, calendars, and events. ([#26281](https://github.com/mastra-ai/mastra/pull/26281))

  ```ts
  import { tools } from '@mastra/connect';

  const outlookTools = await tools({ providers: ['outlook'] })();
  const inbox = await outlookTools.outlook_list_messages.execute({ folderId: 'inbox', limit: 10 });
  ```

### Patch Changes

- Fixed provider generation so aliased integration templates can be discovered and added with `add-provider`. ([#26282](https://github.com/mastra-ai/mastra/pull/26282))

- Fixed delegated Microsoft Word, Excel, and PowerPoint toolsets so file operations default to the connected user's OneDrive and generated tools retain supported request and UUID behavior. ([#26282](https://github.com/mastra-ai/mastra/pull/26282))

- Updated dependencies [[`1b8b0ac`](https://github.com/mastra-ai/mastra/commit/1b8b0ac10e134e33b292f350f519c1d200288525), [`9f03685`](https://github.com/mastra-ai/mastra/commit/9f0368570677b9c36285e4512d0fc3f136594f74), [`dfc1bc6`](https://github.com/mastra-ai/mastra/commit/dfc1bc68646d4948e28aef9faa2a3d3ccfa96de5), [`780ef82`](https://github.com/mastra-ai/mastra/commit/780ef82390d0d403af68810f19cdd4357c02265c), [`1497362`](https://github.com/mastra-ai/mastra/commit/14973622f25aea84ff2fa7186214ca1262f9f6b3), [`280fb9d`](https://github.com/mastra-ai/mastra/commit/280fb9d75e09a408783230e45dc287ba389952d5), [`253aa55`](https://github.com/mastra-ai/mastra/commit/253aa55d8ef301a2ebae6ae83352d0f89c57d0bd), [`9e36f35`](https://github.com/mastra-ai/mastra/commit/9e36f359105f3563710fcb1ed3c0bd7ca6cc8d17), [`c5527a3`](https://github.com/mastra-ai/mastra/commit/c5527a38db8e91e4f6a3f01d8ad3c5183cc96606), [`6a18fc5`](https://github.com/mastra-ai/mastra/commit/6a18fc50948f583ae6190a60a81164a8f02042ff), [`f145b78`](https://github.com/mastra-ai/mastra/commit/f145b788c18849b0ca562d09a61e399fe93d146d), [`1607791`](https://github.com/mastra-ai/mastra/commit/1607791e919cd48dcdb0702dd33ffd7d30c30441), [`d6a6568`](https://github.com/mastra-ai/mastra/commit/d6a65687c4662d20236534ad1b263b40e771e02f), [`f3e1356`](https://github.com/mastra-ai/mastra/commit/f3e1356e60230badc2c3288b60cd2cf6a0587db5), [`1a2ff7f`](https://github.com/mastra-ai/mastra/commit/1a2ff7ff01230ad398e136d395f20d437ff37560), [`422910c`](https://github.com/mastra-ai/mastra/commit/422910cb67758776ebe7403a3b0680f4ae5378e2), [`299d4e3`](https://github.com/mastra-ai/mastra/commit/299d4e3d2887b1525abff64bad61a67425ae6a0d), [`f5136e5`](https://github.com/mastra-ai/mastra/commit/f5136e56c468be0b9ee623983f174366edb7573e), [`81cf36f`](https://github.com/mastra-ai/mastra/commit/81cf36f60d69a090bcd34e1eb53bad2786f193fa), [`6deb7c0`](https://github.com/mastra-ai/mastra/commit/6deb7c0a1e613d19a979e255a906c07b11f7338d)]:
  - @mastra/core@1.81.0-alpha.0

## 1.2.0

### Minor Changes

- In-chat connect prompts for end-user connections. Resource-scoped `tools({ resourceId })` resolutions now include a built-in `request_connection` tool: when a task needs a provider the user hasn't connected, the agent calls it and gets a structured `connect-prompt` payload listing connectable providers with their current connection state, which chat UIs render as a connect card. The connectable set follows the `providers` allowlist when one is set, otherwise the full catalog. The tool is never added to global-only resolutions. ([#26928](https://github.com/mastra-ai/mastra/pull/26928))

  ```ts
  import { tools } from '@mastra/connect';

  export const agent = new Agent({
    // ...
    tools: ctx => tools({ resourceId: ctx.requestContext.get('mastra__resourceId') }),
  });

  // Opt out of the built-in tool:
  tools({ resourceId: userId, connectPrompt: false });
  ```

  `userConnectRoutes()` `providers` is now optional: omit it to expose the full platform catalog on the end-user connect surface. An explicit empty array is still rejected, and configuring an allowlist behaves exactly as before.

  ```ts
  // All catalog providers are connectable:
  userConnectRoutes();

  // Or restrict to an allowlist, as before:
  userConnectRoutes({ providers: ['linear', 'slack'] });
  ```

- Added end-user (per-resource) connections to @mastra/connect. ([#26928](https://github.com/mastra-ai/mastra/pull/26928))

  **Scope tools to an end user**

  `tools()` accepts a new `resourceId` option — a static key or a callback derived per request — so an agent resolves the shared global connections plus that end user's own connections. Every platform call made under a resource scope asserts the key, so one user's connection can never serve another user's request.

  ```ts
  import { tools } from '@mastra/connect';

  // Per-request scoping on an agent:
  new Agent({ tools: ctx => tools({ resourceId: myUserIdFrom(ctx) }) });

  // Static/global usage is unchanged:
  new Agent({ tools: tools({ providers: ['linear'] }) });
  ```

  Calling `tools()` per request is cheap: identical options share one internal snapshot/MCP-client state, with per-resource caching and eviction. The returned resolver is also awaitable, so a dynamic `tools` argument can return it directly.

  **Let end users connect their own accounts**

  A new `userConnectRoutes()` export returns mountable API routes (provider catalog, the caller's connections, connect sessions, status polling, disconnect, and a hosted connect page) gated on the authenticated end user's resource key from `server.auth.mapUserToResourceId`.

  ```ts
  import { Mastra } from '@mastra/core';
  import { userConnectRoutes } from '@mastra/connect';

  export const mastra = new Mastra({
    server: {
      auth: {
        authenticateToken: async token => verifyToken(token),
        mapUserToResourceId: user => user.id,
      },
      apiRoutes: [...userConnectRoutes({ providers: ['linear', 'slack'] })],
    },
  });
  ```

  `credential()` also gains an optional `resourceId` option for asserting a resource-scoped connection's key.

- Added a Microsoft PowerPoint toolset with 18 tools for drive discovery, presentation creation, listing, retrieval, copying, moving, updating, deletion, sharing, versions, thumbnails, and content export. ([#26285](https://github.com/mastra-ai/mastra/pull/26285))

  ```ts
  import { tools } from '@mastra/connect';

  const powerpointTools = await tools({ providers: ['microsoft-powerpoint'] })();
  const drive = await powerpointTools.microsoft_powerpoint_get_user_drive.execute({});
  const presentations = await powerpointTools.microsoft_powerpoint_list_presentations.execute({ drive_id: drive.id });
  ```

- Added a OneDrive toolset with 20 tools for drive discovery, folder and file management, uploads, downloads, copying, moving, sharing, and permissions. ([#26287](https://github.com/mastra-ai/mastra/pull/26287))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const driveAgent = new Agent({
    id: 'drive-agent',
    name: 'Drive agent',
    instructions: 'Use the connected OneDrive tools to manage files and folders.',
    model: 'openai/gpt-5-mini',
    tools: tools({ providers: ['one-drive'] }),
  });
  ```

- Added project-managed provider policies for end-user connections. When `providers` is omitted, `userConnectRoutes()` and the built-in `request_connection` tool now use the project provider list from Mastra Platform. An explicit code allowlist still takes priority. ([#26928](https://github.com/mastra-ai/mastra/pull/26928))

  ```typescript
  // Use the project policy from Mastra Platform.
  userConnectRoutes({});

  // Or enforce a code-level override.
  userConnectRoutes({ providers: ['linear', 'slack'] });
  ```

### Patch Changes

- dependencies updates: ([#28417](https://github.com/mastra-ai/mastra/pull/28417))
  - Updated dependency [`hono@^4.13.13` ↗︎](https://www.npmjs.com/package/hono/v/4.13.13) (from `^4.13.7`, in `devDependencies`)

- Gate end-user connect flows behind a launch route. The vendor authorization link is a bearer capability (anyone who opens it can bind their account to the pending connection), so it now stays server-side: the new `GET /connect/connections/:id/launch` route verifies the caller owns the pending session before 302-redirecting into the provider's OAuth flow, and a forwarded or leaked launch URL returns 404 for anyone but the session owner. The hosted connect page navigates its popup through the launch route automatically. ([#26928](https://github.com/mastra-ai/mastra/pull/26928))

  Breaking response change for custom UIs: `POST /connect/:provider/sessions` now returns `launchUrl` (a server-relative path to the launch route) instead of `connectUrl`. Migrate by navigating to the launch route with the user's session instead of the vendor link:

  ```diff
   const session = await fetch(`${serverUrl}/connect/linear/sessions`, {
     method: 'POST',
     headers: authHeaders,
   }).then(res => res.json());

  -popup.location.href = session.connectUrl;
  +// Same-origin authenticated navigation; the server verifies ownership
  +// before redirecting into the vendor OAuth flow.
  +popup.location.href = `${serverUrl}${session.launchUrl}`;
  ```

- Fixed provider generation to discover template aliases exposed as symlinks. ([#27314](https://github.com/mastra-ai/mastra/pull/27314))

- Fixed delegated Microsoft Office provider generation to use the connected user's OneDrive and preserve supported generic proxy, typed request, and random UUID template patterns. ([#27314](https://github.com/mastra-ai/mastra/pull/27314))

- Updated dependencies [[`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`a15ea70`](https://github.com/mastra-ai/mastra/commit/a15ea70e71ca57242fa61b23e7f0178d77f9af4b), [`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`164b9c1`](https://github.com/mastra-ai/mastra/commit/164b9c196afb3e477e97029c369b34a14b84544b), [`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`a15ea70`](https://github.com/mastra-ai/mastra/commit/a15ea70e71ca57242fa61b23e7f0178d77f9af4b), [`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`f396b43`](https://github.com/mastra-ai/mastra/commit/f396b435c72042fc6d9e82c361fa047675995812), [`c253e13`](https://github.com/mastra-ai/mastra/commit/c253e13ac627d0325f8665004f7af8a49805a9a4), [`0a913e0`](https://github.com/mastra-ai/mastra/commit/0a913e096cb569aea396fa3d9f286cc874179ce8), [`c8f8e41`](https://github.com/mastra-ai/mastra/commit/c8f8e410d39a29b8b69cb7bf90cc9a774cb956f5), [`3dfe2eb`](https://github.com/mastra-ai/mastra/commit/3dfe2eb8c3ef3b18d2395a3618b6214488963d05), [`152e380`](https://github.com/mastra-ai/mastra/commit/152e380aca6fcf74f598a158c710c0e755ceb325), [`08640de`](https://github.com/mastra-ai/mastra/commit/08640de350ff9183c1d9ef568fde4c6ccdf181e4), [`b7ff751`](https://github.com/mastra-ai/mastra/commit/b7ff751ed0fd87a3f93ce438c355c2dcc16e79d5), [`24a821b`](https://github.com/mastra-ai/mastra/commit/24a821b0ff29f527787c0645a7bf7bbe50d27f57), [`551189d`](https://github.com/mastra-ai/mastra/commit/551189d6b6737a928b61335ce80cbe19e1b53bdd), [`99e4867`](https://github.com/mastra-ai/mastra/commit/99e486723d3f0063ae70a39c9840daf92a98fa23), [`a1e248b`](https://github.com/mastra-ai/mastra/commit/a1e248bfe0776ab6ca2a55fed3c423b08fb5ae03), [`0afde2c`](https://github.com/mastra-ai/mastra/commit/0afde2c114aa02b0186ae963c8c83796f8801b60), [`38ff787`](https://github.com/mastra-ai/mastra/commit/38ff787998d56210cfd938439af0fea68703a196), [`929a728`](https://github.com/mastra-ai/mastra/commit/929a7281d411ac515e0befb53a5383741b06d484), [`1fc075a`](https://github.com/mastra-ai/mastra/commit/1fc075ab7f7eddca854512d21149db8212f422eb), [`1fc075a`](https://github.com/mastra-ai/mastra/commit/1fc075ab7f7eddca854512d21149db8212f422eb), [`a5a9179`](https://github.com/mastra-ai/mastra/commit/a5a9179daa5ac1ed49447265038208c9f96cd0f8), [`38ff787`](https://github.com/mastra-ai/mastra/commit/38ff787998d56210cfd938439af0fea68703a196), [`52db47c`](https://github.com/mastra-ai/mastra/commit/52db47cd0d66f891d41a2dbfa36e55b640a30a37), [`8e1247c`](https://github.com/mastra-ai/mastra/commit/8e1247cb26fc1a3cd1c2ac6edaf34fddad897852), [`ed76bdc`](https://github.com/mastra-ai/mastra/commit/ed76bdcc88e09c0f7f0da14ffadca62b1b4a2409), [`2f655e5`](https://github.com/mastra-ai/mastra/commit/2f655e53fcae10a2423e0194a113ce52e70580fe), [`ac953f0`](https://github.com/mastra-ai/mastra/commit/ac953f08a74d063ce0e8d2368b36556f715b1fb0), [`ca04e2c`](https://github.com/mastra-ai/mastra/commit/ca04e2cbb6f5ae13edf006905d9810434b4163fe), [`9ffb79b`](https://github.com/mastra-ai/mastra/commit/9ffb79b17e6ed0f0ec6bd1640218ef2a5fb7c058), [`155e3ac`](https://github.com/mastra-ai/mastra/commit/155e3aca3e57114ce3393bd88f6848c29f37c82b), [`be5c929`](https://github.com/mastra-ai/mastra/commit/be5c9292ac6d4beb7f1020d0dc745edd18842f3d), [`7adffbb`](https://github.com/mastra-ai/mastra/commit/7adffbb3df2f734b59648dcf8d461e7af8d1f914), [`e39aa42`](https://github.com/mastra-ai/mastra/commit/e39aa4237c81a2eb546a899c9739c96d6359737f), [`0d7d5cb`](https://github.com/mastra-ai/mastra/commit/0d7d5cbdccacc0b03697b3400579ea520e382061), [`7c20f00`](https://github.com/mastra-ai/mastra/commit/7c20f008c84db8f4f49e6e95d6dc965482bb2039), [`e20bbd0`](https://github.com/mastra-ai/mastra/commit/e20bbd0ef40475bda611ddfd8ea2721ddac3642c), [`c9ff73d`](https://github.com/mastra-ai/mastra/commit/c9ff73dd24e9473cb0008857105367c99ba839cb), [`f51a29e`](https://github.com/mastra-ai/mastra/commit/f51a29e82b6e2371b5c6aed46141ce20f099c9a9), [`7d58088`](https://github.com/mastra-ai/mastra/commit/7d580884fbf1fb5d90e0761272e2480ed01da70f), [`4ad204d`](https://github.com/mastra-ai/mastra/commit/4ad204dc5bdde76dca26cb7d87c48dd11f97316d), [`f5ebbf3`](https://github.com/mastra-ai/mastra/commit/f5ebbf3b2dc935b8fc068996b4db478815f05bd5), [`decd0a0`](https://github.com/mastra-ai/mastra/commit/decd0a0066286996a4558f63e91a8edfa1143feb), [`e56f88e`](https://github.com/mastra-ai/mastra/commit/e56f88e18d906635b033173abcae637cf361ce8a), [`cd4722a`](https://github.com/mastra-ai/mastra/commit/cd4722a583a0eb75022b1da6a6f8210f8126e486), [`db2a1a6`](https://github.com/mastra-ai/mastra/commit/db2a1a659ecb057ae9ff6798a501ed33dd38b7c7), [`6a4a607`](https://github.com/mastra-ai/mastra/commit/6a4a607e710000e46790e20f28c2355af9ca2a05), [`2499c00`](https://github.com/mastra-ai/mastra/commit/2499c00181520cf7cda756729dc0e0085b85454f), [`de53c27`](https://github.com/mastra-ai/mastra/commit/de53c27a70dbd0c362384691459648043edbee72), [`015c7db`](https://github.com/mastra-ai/mastra/commit/015c7db2acf5c0e364195831c3de2bcc376474fe), [`d580530`](https://github.com/mastra-ai/mastra/commit/d580530ff36d43e752b1f838b3f8e16017e8f92b), [`a6077b7`](https://github.com/mastra-ai/mastra/commit/a6077b7f61bde8d302f20b54a2dced2d969887aa), [`5bd713b`](https://github.com/mastra-ai/mastra/commit/5bd713b4f2ca7769675d949f8052943807c11598), [`5c0a994`](https://github.com/mastra-ai/mastra/commit/5c0a99438ef82cf5584218f250a023371bab3373), [`d3f5000`](https://github.com/mastra-ai/mastra/commit/d3f500024f7b0c107c3786757b3f5481f029d061), [`682ebf6`](https://github.com/mastra-ai/mastra/commit/682ebf6b6f867224acbcb021fc142b902738ad07), [`11c83d5`](https://github.com/mastra-ai/mastra/commit/11c83d53331588e06623d5d4a35baa606bbaa424), [`dd6205e`](https://github.com/mastra-ai/mastra/commit/dd6205e985e5fd76b59d000076ab199143c989eb), [`97ade4e`](https://github.com/mastra-ai/mastra/commit/97ade4e8621a9afd01a1f38b921519ddc3086568), [`c8b8e27`](https://github.com/mastra-ai/mastra/commit/c8b8e27e9b26d9a08bc61d2e663804f25ae4fa2d), [`8ae87fa`](https://github.com/mastra-ai/mastra/commit/8ae87fadd01daa128086e015473881bf55d6e47b), [`fe73073`](https://github.com/mastra-ai/mastra/commit/fe73073027b4884d1a301e6d6cc4f0bf168b43ae), [`2ca9e35`](https://github.com/mastra-ai/mastra/commit/2ca9e3522f117cc12fee7a9dad2f5961cd41164e), [`d1aee64`](https://github.com/mastra-ai/mastra/commit/d1aee64e65968744c118440d2d01eb4fba3616d6), [`20f40eb`](https://github.com/mastra-ai/mastra/commit/20f40ebf5623b059336f4c3000d47755941b4451), [`7adffbb`](https://github.com/mastra-ai/mastra/commit/7adffbb3df2f734b59648dcf8d461e7af8d1f914), [`e718b91`](https://github.com/mastra-ai/mastra/commit/e718b91a64eb720cd755b7fd78255d0ab5a412de), [`9a9085e`](https://github.com/mastra-ai/mastra/commit/9a9085ef3481c31093152ea9976759c72dc3fd89), [`35806cb`](https://github.com/mastra-ai/mastra/commit/35806cb9b62dfed212b238d00148341d8b2f68ac), [`2fed0ad`](https://github.com/mastra-ai/mastra/commit/2fed0ad258322811ea7f2107f1121c6d5dee1c59), [`823a389`](https://github.com/mastra-ai/mastra/commit/823a3890deb5cf14484fd655c8360df4c41c4aed), [`6fea510`](https://github.com/mastra-ai/mastra/commit/6fea51000dfc4f249993a7d3959ad41ca6c422ca), [`9a83d42`](https://github.com/mastra-ai/mastra/commit/9a83d42b2461dd1629021d05704939b641330d5b), [`703b0a1`](https://github.com/mastra-ai/mastra/commit/703b0a1cb342d3a6fce72b5b07685fbb31695674), [`bfce5b6`](https://github.com/mastra-ai/mastra/commit/bfce5b6982dc17a6944484b1ee9b333f6f5023d6), [`95c6e7c`](https://github.com/mastra-ai/mastra/commit/95c6e7caf4929d941f958e3f146b551e25eaeef3), [`2447071`](https://github.com/mastra-ai/mastra/commit/2447071b11d7a5f159e6dc726eb5df0aa0db69da), [`ff35b8c`](https://github.com/mastra-ai/mastra/commit/ff35b8c3d86136509d31b87fed7f789a572dc1af), [`59421d0`](https://github.com/mastra-ai/mastra/commit/59421d0137a0642c60b687567e33bf2358be4c64), [`501b207`](https://github.com/mastra-ai/mastra/commit/501b207b1b6300af44b5b8f40ff33adfe7a9d195), [`3143101`](https://github.com/mastra-ai/mastra/commit/31431019ddd56d0b5677f8cd169f715f0e907266), [`2829b0e`](https://github.com/mastra-ai/mastra/commit/2829b0eae687d36c8f864eba4051225ae3b82343), [`e053569`](https://github.com/mastra-ai/mastra/commit/e05356995ee8c807516d8aff836a8363dba7eee6), [`d9245dd`](https://github.com/mastra-ai/mastra/commit/d9245dd486349163bfc6468ab45e5600abc6a59e), [`ab1727d`](https://github.com/mastra-ai/mastra/commit/ab1727d5cafb64e36b04fad9f8871dc6640d2420), [`4fc17c6`](https://github.com/mastra-ai/mastra/commit/4fc17c65e85628a71201bf7490fca1db8376cf71), [`a9ad47d`](https://github.com/mastra-ai/mastra/commit/a9ad47d8c3186e51142b9c1a3ed1e8e29ade2338), [`358c711`](https://github.com/mastra-ai/mastra/commit/358c71145d677394ce03a019156bc464afe6cc76), [`dbdfaee`](https://github.com/mastra-ai/mastra/commit/dbdfaee279dab2a5dca31134ca1967eb582e639c), [`cf0ca8b`](https://github.com/mastra-ai/mastra/commit/cf0ca8b55d67a3ccf6ee7835e4dd2addea0c82a8), [`2ded35c`](https://github.com/mastra-ai/mastra/commit/2ded35cb0c97b26f641a9eb9a5747d32164d45c9), [`875a657`](https://github.com/mastra-ai/mastra/commit/875a65748d5e03b436bab01d7f9fe782fa2941e7), [`d3e8ec7`](https://github.com/mastra-ai/mastra/commit/d3e8ec74e90bedefc28414e459ec9c5d52c97ccc), [`ddb7721`](https://github.com/mastra-ai/mastra/commit/ddb77211bc797c45fe434baac5c44c4193c1381e), [`d1aee64`](https://github.com/mastra-ai/mastra/commit/d1aee64e65968744c118440d2d01eb4fba3616d6), [`d58fe2a`](https://github.com/mastra-ai/mastra/commit/d58fe2ac5cd64a96dca05657f07df18f23db14e1), [`7662736`](https://github.com/mastra-ai/mastra/commit/7662736615043b8f4d0d2e7277094936ff2c88d6), [`5e88354`](https://github.com/mastra-ai/mastra/commit/5e883545edd6082e741cdce1d192e0e83fa5dc2e), [`5bb592a`](https://github.com/mastra-ai/mastra/commit/5bb592a862869d529d8d6ca48772cd0e1863f224), [`a1e248b`](https://github.com/mastra-ai/mastra/commit/a1e248bfe0776ab6ca2a55fed3c423b08fb5ae03), [`bd508a2`](https://github.com/mastra-ai/mastra/commit/bd508a2dec8c550baec245bfffc2d0853386e2eb), [`875a657`](https://github.com/mastra-ai/mastra/commit/875a65748d5e03b436bab01d7f9fe782fa2941e7), [`6f5eadb`](https://github.com/mastra-ai/mastra/commit/6f5eadbf7744a48ee742b940455e969922c3277d), [`578cb67`](https://github.com/mastra-ai/mastra/commit/578cb670bd8621538eda4afc1f25139e5903aab9), [`4278b9d`](https://github.com/mastra-ai/mastra/commit/4278b9dfb8aef7f274e4dfb102597cc0400475ee), [`2ac8cf1`](https://github.com/mastra-ai/mastra/commit/2ac8cf1435ba3abae9dba7b6c34f1c02f75eab21), [`1283717`](https://github.com/mastra-ai/mastra/commit/1283717ecfc652da293aafe6ff582afa07ca84a5), [`875a657`](https://github.com/mastra-ai/mastra/commit/875a65748d5e03b436bab01d7f9fe782fa2941e7), [`2b9f9a5`](https://github.com/mastra-ai/mastra/commit/2b9f9a55799ee7a6020a063d2419096429254481), [`307b711`](https://github.com/mastra-ai/mastra/commit/307b711bbe73132f1f319c3326333d49bc23b79d), [`45c1d16`](https://github.com/mastra-ai/mastra/commit/45c1d16c4f0cd3e5b18d2a788fb998c70b45b7c0), [`dc10589`](https://github.com/mastra-ai/mastra/commit/dc1058900dd9be01638d43491ddfd2037da12bac), [`339da0b`](https://github.com/mastra-ai/mastra/commit/339da0bef7e2e5570f533f6b41abbd746190bffb), [`34ee1d1`](https://github.com/mastra-ai/mastra/commit/34ee1d16226852f57d1f8bb34ee7a88397e5cce2), [`8c61247`](https://github.com/mastra-ai/mastra/commit/8c6124708341d699c3b1f3bb19f19be468923483), [`a9f392e`](https://github.com/mastra-ai/mastra/commit/a9f392e60e5bc1fab66280314bab5f697e8d7c09), [`fdd2201`](https://github.com/mastra-ai/mastra/commit/fdd22014f6fbfa115eba53cff42063544af2ff41), [`5c56910`](https://github.com/mastra-ai/mastra/commit/5c56910b2647e11cbb6880431e556471b25ba949), [`66da6af`](https://github.com/mastra-ai/mastra/commit/66da6af573224af3daeb8767cddbd6112ad2c5e4), [`b7ff751`](https://github.com/mastra-ai/mastra/commit/b7ff751ed0fd87a3f93ce438c355c2dcc16e79d5), [`0811cda`](https://github.com/mastra-ai/mastra/commit/0811cda8d22476cf1393b429a63aaefa5292048c), [`1e31034`](https://github.com/mastra-ai/mastra/commit/1e31034b30cb9661e38af548dfda646aee74f08f), [`17444a7`](https://github.com/mastra-ai/mastra/commit/17444a7e46b656b3877faad6e61d5637f435b291), [`a7cc444`](https://github.com/mastra-ai/mastra/commit/a7cc44423357eaa1e0a73c63ce28ba08ca2ce85c), [`3cdaaa8`](https://github.com/mastra-ai/mastra/commit/3cdaaa86f48812bdae1077e55be1d58dd5e85fc5), [`3be96ae`](https://github.com/mastra-ai/mastra/commit/3be96ae2f65a2ff3b2189fb79fd03b7eedee3dbe), [`852110d`](https://github.com/mastra-ai/mastra/commit/852110d4eeaf5ab74ea94747343501700033a1e8), [`f3bc1ca`](https://github.com/mastra-ai/mastra/commit/f3bc1caddb161453f8e2636fd0fc96d9b60e2719), [`b63456b`](https://github.com/mastra-ai/mastra/commit/b63456befb5f51d1a2b1288225f02c30738b6099), [`f156ad0`](https://github.com/mastra-ai/mastra/commit/f156ad0b7ed6b0ba286efd9040c061c9240d55c3), [`580452a`](https://github.com/mastra-ai/mastra/commit/580452acbbb9812eae1b31d4f3ded716c348a78b), [`4303017`](https://github.com/mastra-ai/mastra/commit/4303017f393b9c09f692837d8e9e7a19f6539cf4)]:
  - @mastra/core@1.80.0
  - @mastra/discord@1.3.2
  - @mastra/mcp@2.6.0
  - @mastra/slack@1.8.0
  - @mastra/teams@0.1.3
  - @mastra/telegram@0.2.4

## 1.2.0-alpha.2

### Minor Changes

- Added a Microsoft PowerPoint toolset with 18 tools for drive discovery, presentation creation, listing, retrieval, copying, moving, updating, deletion, sharing, versions, thumbnails, and content export. ([#26285](https://github.com/mastra-ai/mastra/pull/26285))

  ```ts
  import { tools } from '@mastra/connect';

  const powerpointTools = await tools({ providers: ['microsoft-powerpoint'] })();
  const drive = await powerpointTools.microsoft_powerpoint_get_user_drive.execute({});
  const presentations = await powerpointTools.microsoft_powerpoint_list_presentations.execute({ drive_id: drive.id });
  ```

- Added a OneDrive toolset with 20 tools for drive discovery, folder and file management, uploads, downloads, copying, moving, sharing, and permissions. ([#26287](https://github.com/mastra-ai/mastra/pull/26287))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { tools } from '@mastra/connect';

  const driveAgent = new Agent({
    id: 'drive-agent',
    name: 'Drive agent',
    instructions: 'Use the connected OneDrive tools to manage files and folders.',
    model: 'openai/gpt-5-mini',
    tools: tools({ providers: ['one-drive'] }),
  });
  ```

### Patch Changes

- dependencies updates: ([#28417](https://github.com/mastra-ai/mastra/pull/28417))
  - Updated dependency [`hono@^4.13.13` ↗︎](https://www.npmjs.com/package/hono/v/4.13.13) (from `^4.13.7`, in `devDependencies`)
- Updated dependencies [[`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`ce5d473`](https://github.com/mastra-ai/mastra/commit/ce5d4731eeeb44779748852618b95c5cb6485bed), [`0a913e0`](https://github.com/mastra-ai/mastra/commit/0a913e096cb569aea396fa3d9f286cc874179ce8), [`3dfe2eb`](https://github.com/mastra-ai/mastra/commit/3dfe2eb8c3ef3b18d2395a3618b6214488963d05), [`152e380`](https://github.com/mastra-ai/mastra/commit/152e380aca6fcf74f598a158c710c0e755ceb325), [`99e4867`](https://github.com/mastra-ai/mastra/commit/99e486723d3f0063ae70a39c9840daf92a98fa23), [`929a728`](https://github.com/mastra-ai/mastra/commit/929a7281d411ac515e0befb53a5383741b06d484), [`52db47c`](https://github.com/mastra-ai/mastra/commit/52db47cd0d66f891d41a2dbfa36e55b640a30a37), [`7adffbb`](https://github.com/mastra-ai/mastra/commit/7adffbb3df2f734b59648dcf8d461e7af8d1f914), [`f51a29e`](https://github.com/mastra-ai/mastra/commit/f51a29e82b6e2371b5c6aed46141ce20f099c9a9), [`5c0a994`](https://github.com/mastra-ai/mastra/commit/5c0a99438ef82cf5584218f250a023371bab3373), [`7adffbb`](https://github.com/mastra-ai/mastra/commit/7adffbb3df2f734b59648dcf8d461e7af8d1f914), [`823a389`](https://github.com/mastra-ai/mastra/commit/823a3890deb5cf14484fd655c8360df4c41c4aed), [`ff35b8c`](https://github.com/mastra-ai/mastra/commit/ff35b8c3d86136509d31b87fed7f789a572dc1af), [`501b207`](https://github.com/mastra-ai/mastra/commit/501b207b1b6300af44b5b8f40ff33adfe7a9d195), [`d9245dd`](https://github.com/mastra-ai/mastra/commit/d9245dd486349163bfc6468ab45e5600abc6a59e), [`358c711`](https://github.com/mastra-ai/mastra/commit/358c71145d677394ce03a019156bc464afe6cc76), [`dbdfaee`](https://github.com/mastra-ai/mastra/commit/dbdfaee279dab2a5dca31134ca1967eb582e639c), [`fdd2201`](https://github.com/mastra-ai/mastra/commit/fdd22014f6fbfa115eba53cff42063544af2ff41), [`4303017`](https://github.com/mastra-ai/mastra/commit/4303017f393b9c09f692837d8e9e7a19f6539cf4)]:
  - @mastra/core@1.80.0-alpha.4
  - @mastra/discord@1.3.2-alpha.0
  - @mastra/mcp@2.6.0-alpha.1
  - @mastra/slack@1.8.0-alpha.1
  - @mastra/teams@0.1.3-alpha.0
  - @mastra/telegram@0.2.4-alpha.0

## 1.2.0-alpha.1

### Patch Changes

- Fixed provider generation to discover template aliases exposed as symlinks. ([#27314](https://github.com/mastra-ai/mastra/pull/27314))

- Fixed delegated Microsoft Office provider generation to use the connected user's OneDrive and preserve supported generic proxy, typed request, and random UUID template patterns. ([#27314](https://github.com/mastra-ai/mastra/pull/27314))

- Updated dependencies [[`b7ff751`](https://github.com/mastra-ai/mastra/commit/b7ff751ed0fd87a3f93ce438c355c2dcc16e79d5), [`ca04e2c`](https://github.com/mastra-ai/mastra/commit/ca04e2cbb6f5ae13edf006905d9810434b4163fe), [`decd0a0`](https://github.com/mastra-ai/mastra/commit/decd0a0066286996a4558f63e91a8edfa1143feb), [`5bd713b`](https://github.com/mastra-ai/mastra/commit/5bd713b4f2ca7769675d949f8052943807c11598), [`2ca9e35`](https://github.com/mastra-ai/mastra/commit/2ca9e3522f117cc12fee7a9dad2f5961cd41164e), [`2ded35c`](https://github.com/mastra-ai/mastra/commit/2ded35cb0c97b26f641a9eb9a5747d32164d45c9), [`2b9f9a5`](https://github.com/mastra-ai/mastra/commit/2b9f9a55799ee7a6020a063d2419096429254481), [`34ee1d1`](https://github.com/mastra-ai/mastra/commit/34ee1d16226852f57d1f8bb34ee7a88397e5cce2), [`b7ff751`](https://github.com/mastra-ai/mastra/commit/b7ff751ed0fd87a3f93ce438c355c2dcc16e79d5), [`1e31034`](https://github.com/mastra-ai/mastra/commit/1e31034b30cb9661e38af548dfda646aee74f08f)]:
  - @mastra/core@1.80.0-alpha.3

## 1.2.0-alpha.0

### Minor Changes

- In-chat connect prompts for end-user connections. Resource-scoped `tools({ resourceId })` resolutions now include a built-in `request_connection` tool: when a task needs a provider the user hasn't connected, the agent calls it and gets a structured `connect-prompt` payload listing connectable providers with their current connection state, which chat UIs render as a connect card. The connectable set follows the `providers` allowlist when one is set, otherwise the full catalog. The tool is never added to global-only resolutions. ([#26928](https://github.com/mastra-ai/mastra/pull/26928))

  ```ts
  import { tools } from '@mastra/connect';

  export const agent = new Agent({
    // ...
    tools: ctx => tools({ resourceId: ctx.requestContext.get('mastra__resourceId') }),
  });

  // Opt out of the built-in tool:
  tools({ resourceId: userId, connectPrompt: false });
  ```

  `userConnectRoutes()` `providers` is now optional: omit it to expose the full platform catalog on the end-user connect surface. An explicit empty array is still rejected, and configuring an allowlist behaves exactly as before.

  ```ts
  // All catalog providers are connectable:
  userConnectRoutes();

  // Or restrict to an allowlist, as before:
  userConnectRoutes({ providers: ['linear', 'slack'] });
  ```

- Added end-user (per-resource) connections to @mastra/connect. ([#26928](https://github.com/mastra-ai/mastra/pull/26928))

  **Scope tools to an end user**

  `tools()` accepts a new `resourceId` option — a static key or a callback derived per request — so an agent resolves the shared global connections plus that end user's own connections. Every platform call made under a resource scope asserts the key, so one user's connection can never serve another user's request.

  ```ts
  import { tools } from '@mastra/connect';

  // Per-request scoping on an agent:
  new Agent({ tools: ctx => tools({ resourceId: myUserIdFrom(ctx) }) });

  // Static/global usage is unchanged:
  new Agent({ tools: tools({ providers: ['linear'] }) });
  ```

  Calling `tools()` per request is cheap: identical options share one internal snapshot/MCP-client state, with per-resource caching and eviction. The returned resolver is also awaitable, so a dynamic `tools` argument can return it directly.

  **Let end users connect their own accounts**

  A new `userConnectRoutes()` export returns mountable API routes (provider catalog, the caller's connections, connect sessions, status polling, disconnect, and a hosted connect page) gated on the authenticated end user's resource key from `server.auth.mapUserToResourceId`.

  ```ts
  import { Mastra } from '@mastra/core';
  import { userConnectRoutes } from '@mastra/connect';

  export const mastra = new Mastra({
    server: {
      auth: {
        authenticateToken: async token => verifyToken(token),
        mapUserToResourceId: user => user.id,
      },
      apiRoutes: [...userConnectRoutes({ providers: ['linear', 'slack'] })],
    },
  });
  ```

  `credential()` also gains an optional `resourceId` option for asserting a resource-scoped connection's key.

- Added project-managed provider policies for end-user connections. When `providers` is omitted, `userConnectRoutes()` and the built-in `request_connection` tool now use the project provider list from Mastra Platform. An explicit code allowlist still takes priority. ([#26928](https://github.com/mastra-ai/mastra/pull/26928))

  ```typescript
  // Use the project policy from Mastra Platform.
  userConnectRoutes({});

  // Or enforce a code-level override.
  userConnectRoutes({ providers: ['linear', 'slack'] });
  ```

### Patch Changes

- Gate end-user connect flows behind a launch route. The vendor authorization link is a bearer capability (anyone who opens it can bind their account to the pending connection), so it now stays server-side: the new `GET /connect/connections/:id/launch` route verifies the caller owns the pending session before 302-redirecting into the provider's OAuth flow, and a forwarded or leaked launch URL returns 404 for anyone but the session owner. The hosted connect page navigates its popup through the launch route automatically. ([#26928](https://github.com/mastra-ai/mastra/pull/26928))

  Breaking response change for custom UIs: `POST /connect/:provider/sessions` now returns `launchUrl` (a server-relative path to the launch route) instead of `connectUrl`. Migrate by navigating to the launch route with the user's session instead of the vendor link:

  ```diff
   const session = await fetch(`${serverUrl}/connect/linear/sessions`, {
     method: 'POST',
     headers: authHeaders,
   }).then(res => res.json());

  -popup.location.href = session.connectUrl;
  +// Same-origin authenticated navigation; the server verifies ownership
  +// before redirecting into the vendor OAuth flow.
  +popup.location.href = `${serverUrl}${session.launchUrl}`;
  ```

- Updated dependencies [[`a15ea70`](https://github.com/mastra-ai/mastra/commit/a15ea70e71ca57242fa61b23e7f0178d77f9af4b), [`a15ea70`](https://github.com/mastra-ai/mastra/commit/a15ea70e71ca57242fa61b23e7f0178d77f9af4b), [`c253e13`](https://github.com/mastra-ai/mastra/commit/c253e13ac627d0325f8665004f7af8a49805a9a4), [`c8f8e41`](https://github.com/mastra-ai/mastra/commit/c8f8e410d39a29b8b69cb7bf90cc9a774cb956f5), [`08640de`](https://github.com/mastra-ai/mastra/commit/08640de350ff9183c1d9ef568fde4c6ccdf181e4), [`a1e248b`](https://github.com/mastra-ai/mastra/commit/a1e248bfe0776ab6ca2a55fed3c423b08fb5ae03), [`0afde2c`](https://github.com/mastra-ai/mastra/commit/0afde2c114aa02b0186ae963c8c83796f8801b60), [`a5a9179`](https://github.com/mastra-ai/mastra/commit/a5a9179daa5ac1ed49447265038208c9f96cd0f8), [`8e1247c`](https://github.com/mastra-ai/mastra/commit/8e1247cb26fc1a3cd1c2ac6edaf34fddad897852), [`ed76bdc`](https://github.com/mastra-ai/mastra/commit/ed76bdcc88e09c0f7f0da14ffadca62b1b4a2409), [`2f655e5`](https://github.com/mastra-ai/mastra/commit/2f655e53fcae10a2423e0194a113ce52e70580fe), [`be5c929`](https://github.com/mastra-ai/mastra/commit/be5c9292ac6d4beb7f1020d0dc745edd18842f3d), [`e39aa42`](https://github.com/mastra-ai/mastra/commit/e39aa4237c81a2eb546a899c9739c96d6359737f), [`e20bbd0`](https://github.com/mastra-ai/mastra/commit/e20bbd0ef40475bda611ddfd8ea2721ddac3642c), [`c9ff73d`](https://github.com/mastra-ai/mastra/commit/c9ff73dd24e9473cb0008857105367c99ba839cb), [`7d58088`](https://github.com/mastra-ai/mastra/commit/7d580884fbf1fb5d90e0761272e2480ed01da70f), [`db2a1a6`](https://github.com/mastra-ai/mastra/commit/db2a1a659ecb057ae9ff6798a501ed33dd38b7c7), [`6a4a607`](https://github.com/mastra-ai/mastra/commit/6a4a607e710000e46790e20f28c2355af9ca2a05), [`de53c27`](https://github.com/mastra-ai/mastra/commit/de53c27a70dbd0c362384691459648043edbee72), [`015c7db`](https://github.com/mastra-ai/mastra/commit/015c7db2acf5c0e364195831c3de2bcc376474fe), [`d3f5000`](https://github.com/mastra-ai/mastra/commit/d3f500024f7b0c107c3786757b3f5481f029d061), [`8ae87fa`](https://github.com/mastra-ai/mastra/commit/8ae87fadd01daa128086e015473881bf55d6e47b), [`20f40eb`](https://github.com/mastra-ai/mastra/commit/20f40ebf5623b059336f4c3000d47755941b4451), [`35806cb`](https://github.com/mastra-ai/mastra/commit/35806cb9b62dfed212b238d00148341d8b2f68ac), [`2fed0ad`](https://github.com/mastra-ai/mastra/commit/2fed0ad258322811ea7f2107f1121c6d5dee1c59), [`6fea510`](https://github.com/mastra-ai/mastra/commit/6fea51000dfc4f249993a7d3959ad41ca6c422ca), [`bfce5b6`](https://github.com/mastra-ai/mastra/commit/bfce5b6982dc17a6944484b1ee9b333f6f5023d6), [`95c6e7c`](https://github.com/mastra-ai/mastra/commit/95c6e7caf4929d941f958e3f146b551e25eaeef3), [`2829b0e`](https://github.com/mastra-ai/mastra/commit/2829b0eae687d36c8f864eba4051225ae3b82343), [`e053569`](https://github.com/mastra-ai/mastra/commit/e05356995ee8c807516d8aff836a8363dba7eee6), [`a9ad47d`](https://github.com/mastra-ai/mastra/commit/a9ad47d8c3186e51142b9c1a3ed1e8e29ade2338), [`cf0ca8b`](https://github.com/mastra-ai/mastra/commit/cf0ca8b55d67a3ccf6ee7835e4dd2addea0c82a8), [`875a657`](https://github.com/mastra-ai/mastra/commit/875a65748d5e03b436bab01d7f9fe782fa2941e7), [`d3e8ec7`](https://github.com/mastra-ai/mastra/commit/d3e8ec74e90bedefc28414e459ec9c5d52c97ccc), [`d58fe2a`](https://github.com/mastra-ai/mastra/commit/d58fe2ac5cd64a96dca05657f07df18f23db14e1), [`a1e248b`](https://github.com/mastra-ai/mastra/commit/a1e248bfe0776ab6ca2a55fed3c423b08fb5ae03), [`bd508a2`](https://github.com/mastra-ai/mastra/commit/bd508a2dec8c550baec245bfffc2d0853386e2eb), [`875a657`](https://github.com/mastra-ai/mastra/commit/875a65748d5e03b436bab01d7f9fe782fa2941e7), [`578cb67`](https://github.com/mastra-ai/mastra/commit/578cb670bd8621538eda4afc1f25139e5903aab9), [`2ac8cf1`](https://github.com/mastra-ai/mastra/commit/2ac8cf1435ba3abae9dba7b6c34f1c02f75eab21), [`875a657`](https://github.com/mastra-ai/mastra/commit/875a65748d5e03b436bab01d7f9fe782fa2941e7), [`307b711`](https://github.com/mastra-ai/mastra/commit/307b711bbe73132f1f319c3326333d49bc23b79d), [`dc10589`](https://github.com/mastra-ai/mastra/commit/dc1058900dd9be01638d43491ddfd2037da12bac), [`339da0b`](https://github.com/mastra-ai/mastra/commit/339da0bef7e2e5570f533f6b41abbd746190bffb), [`8c61247`](https://github.com/mastra-ai/mastra/commit/8c6124708341d699c3b1f3bb19f19be468923483), [`5c56910`](https://github.com/mastra-ai/mastra/commit/5c56910b2647e11cbb6880431e556471b25ba949), [`66da6af`](https://github.com/mastra-ai/mastra/commit/66da6af573224af3daeb8767cddbd6112ad2c5e4), [`17444a7`](https://github.com/mastra-ai/mastra/commit/17444a7e46b656b3877faad6e61d5637f435b291), [`f3bc1ca`](https://github.com/mastra-ai/mastra/commit/f3bc1caddb161453f8e2636fd0fc96d9b60e2719), [`f156ad0`](https://github.com/mastra-ai/mastra/commit/f156ad0b7ed6b0ba286efd9040c061c9240d55c3)]:
  - @mastra/core@1.80.0-alpha.0
  - @mastra/mcp@2.6.0-alpha.0
  - @mastra/slack@1.8.0-alpha.0

## 1.1.0

### Minor Changes

- Added Microsoft Teams as a supported Connect channel. When MASTRA_ENCRYPTION_KEY is unset, the Teams install store is encrypted with a key derived from the platform access token and a warning is logged; projects without a Teams connection are unaffected. ([#27094](https://github.com/mastra-ai/mastra/pull/27094))

- Added end-user (per-resource) connections to @mastra/connect. ([#26923](https://github.com/mastra-ai/mastra/pull/26923))

  **Scope tools to an end user**

  `tools()` accepts a new `resourceId` option — a static key or a callback derived per request — so an agent resolves the shared global connections plus that end user's own connections. Every platform call made under a resource scope asserts the key, so one user's connection can never serve another user's request.

  ```ts
  import { tools } from '@mastra/connect';

  // Per-request scoping on an agent:
  new Agent({ tools: ctx => tools({ resourceId: myUserIdFrom(ctx) }) });

  // Static/global usage is unchanged:
  new Agent({ tools: tools({ providers: ['linear'] }) });
  ```

  Calling `tools()` per request is cheap: identical options share one internal snapshot/MCP-client state, with per-resource caching and eviction. The returned resolver is also awaitable, so a dynamic `tools` argument can return it directly.

  **Let end users connect their own accounts**

  A new `userConnectRoutes()` export returns mountable API routes (provider catalog, the caller's connections, connect sessions, status polling, disconnect, and a hosted connect page) gated on the authenticated end user's resource key from `server.auth.mapUserToResourceId`.

  ```ts
  import { Mastra } from '@mastra/core';
  import { userConnectRoutes } from '@mastra/connect';

  export const mastra = new Mastra({
    server: {
      auth: {
        authenticateToken: async token => verifyToken(token),
        mapUserToResourceId: user => user.id,
      },
      apiRoutes: [...userConnectRoutes({ providers: ['linear', 'slack'] })],
    },
  });
  ```

  `credential()` also gains an optional `resourceId` option for asserting a resource-scoped connection's key.

- Added a callback form to tools() for per-request options. Pass a function that reads the request context and returns ToolsOptions to vary tool filters and approval policies per request (for example by user role), without losing the snapshot cache: resolutions producing the same options share one cached snapshot with the usual TTL semantics. ([#27160](https://github.com/mastra-ai/mastra/pull/27160))

  **Before** (per-request resolver, re-fetches every request):

  ```ts
  tools: async ctx => {
    const role = ctx.requestContext?.get('role');
    return tools({
      providers: {
        linear: role === 'viewer' ? { allowTools: ['linear_list_*'] } : { requireApproval: ['linear_delete_*'] },
      },
    })(ctx);
  };
  ```

  **After** (one resolver, cache intact):

  ```ts
  tools: tools(ctx => ({
    providers: {
      linear:
        ctx?.requestContext?.get('role') === 'viewer'
          ? { allowTools: ['linear_list_*'] }
          : { requireApproval: ['linear_delete_*'] },
    },
  }));
  ```

### Patch Changes

- Fixed project-level Connect activity showing empty on the Mastra platform. @mastra/connect now sends its configured project id (MASTRA_PROJECT_ID or the projectId option) with every proxied provider request, so the platform can attribute tool and channel activity to the right project. ([#26932](https://github.com/mastra-ai/mastra/pull/26932))

  ```typescript
  import { tools } from '@mastra/connect';

  // Uses MASTRA_PROJECT_ID by default; pass projectId to override.
  const agentTools = tools({ projectId: 'proj_123' });
  ```

- **Google Drive** ([#27156](https://github.com/mastra-ai/mastra/pull/27156))

  - Fixed `google_drive_create_folder`, `google_drive_upload_document`, and `google_drive_move_file` failing with 404 errors on shared drives. Agents can now write to team shared drives.
  - Added `google_drive_export_file` for exporting Docs, Sheets, and Slides to PDF and other formats.
  - Added `google_drive_list_revisions` for listing a file's revision history.

  ```ts
  const toolset = await tools({ providers: ['google-drive'] })();

  await toolset.google_drive_export_file.execute({
    fileId: '1Kj3d86Z-Sfd56YP4dImQ-ggMRyP2QZ_BRO33zOO224c',
    mimeType: 'application/pdf',
  });
  ```

  **Fireflies**

  - Fixed `fireflies_get_transcript` failing validation on every transcript. Fireflies returns numeric `speaker_id`, `start_time`, and `end_time` values that the schema only accepted as strings; the tool now accepts and normalizes them.

- `@mastra/mcp` and `@mastra/connect` now require `@mastra/core` 1.79.0 or later. Upgrade `@mastra/core` together with them: ([#27674](https://github.com/mastra-ai/mastra/pull/27674))

  ```bash
  # Before: @mastra/core 1.78.x with an older @mastra/mcp
  npm install @mastra/mcp@latest # peer dependency error

  # After
  npm install @mastra/core@latest @mastra/mcp@latest @mastra/connect@latest
  ```

- Bump for npm ([#27221](https://github.com/mastra-ai/mastra/pull/27221))

- Updated dependencies [[`dbde4bf`](https://github.com/mastra-ai/mastra/commit/dbde4bf36ac016abcda61868cc6f792f9d07abee), [`f3cf773`](https://github.com/mastra-ai/mastra/commit/f3cf77305f6e0447ce3d7d100087c3b828a4f509), [`f3cf773`](https://github.com/mastra-ai/mastra/commit/f3cf77305f6e0447ce3d7d100087c3b828a4f509), [`f3cf773`](https://github.com/mastra-ai/mastra/commit/f3cf77305f6e0447ce3d7d100087c3b828a4f509), [`3af753f`](https://github.com/mastra-ai/mastra/commit/3af753fb40a2b8f7ab17b1cf16cd4da7e1b020a6), [`ec84d93`](https://github.com/mastra-ai/mastra/commit/ec84d93cda24d56a0812086fcaace9e68ce8e089), [`6362d32`](https://github.com/mastra-ai/mastra/commit/6362d32a905d32820dcab3b9a039ebc1cec4f444), [`1c9fd9b`](https://github.com/mastra-ai/mastra/commit/1c9fd9bbdd4258c0d86c89cac6ae68c5023a2590), [`59c02f5`](https://github.com/mastra-ai/mastra/commit/59c02f53955dde397f343f2107060ed70bbe63c5), [`e3678a5`](https://github.com/mastra-ai/mastra/commit/e3678a564cf3bb5922112b4dca65973c5fdc0a92), [`934ec13`](https://github.com/mastra-ai/mastra/commit/934ec1315e8ee4b73067864f56a9fcc8105e8512), [`9b60f12`](https://github.com/mastra-ai/mastra/commit/9b60f12b13b28c9664a839aef435e6d10898644d), [`14f17b8`](https://github.com/mastra-ai/mastra/commit/14f17b86e2b162623bb22942c7930c2113a6d8a1), [`9c4d65f`](https://github.com/mastra-ai/mastra/commit/9c4d65f41ee21e407f0015b0e745881288f69d05), [`48bee02`](https://github.com/mastra-ai/mastra/commit/48bee02e1a5cef20f4da67720191d5e85cdca13c), [`f885386`](https://github.com/mastra-ai/mastra/commit/f885386b79be0e4d784067b0e26608971e0cc788), [`915fbe6`](https://github.com/mastra-ai/mastra/commit/915fbe67e974edbeba4dbd3afeaec4d68b34b118), [`f1b596e`](https://github.com/mastra-ai/mastra/commit/f1b596e3219bd8721079611c62b92b8f0f6c12d9), [`d93662b`](https://github.com/mastra-ai/mastra/commit/d93662bfee9313c376cff90e910e05ec9b0634ea), [`871f3c8`](https://github.com/mastra-ai/mastra/commit/871f3c801640148cffa09474fc9f9032495ddccf), [`44e35e4`](https://github.com/mastra-ai/mastra/commit/44e35e47491ad5fd9f771526d5d8c312644000ec), [`336692a`](https://github.com/mastra-ai/mastra/commit/336692a646e28d24b303eefdb8fdbe64e4b4e801), [`41b7f34`](https://github.com/mastra-ai/mastra/commit/41b7f3422a97f1385a285002b7e6f898eb5c7b06), [`f1c68eb`](https://github.com/mastra-ai/mastra/commit/f1c68eb4ae080d8cbbc694ae580850d8fa94dece), [`97f78c3`](https://github.com/mastra-ai/mastra/commit/97f78c3cf104600887e08e94cc073c973bb53c3b), [`e13dddd`](https://github.com/mastra-ai/mastra/commit/e13dddd4f5ac10448cd37009c31efedbf4c40ff4), [`9c66073`](https://github.com/mastra-ai/mastra/commit/9c66073db33749ab622d54db7e8885f183451ca4), [`6bfe708`](https://github.com/mastra-ai/mastra/commit/6bfe7087fcc27a08c8cba95a45c5da353188bb9c), [`3624981`](https://github.com/mastra-ai/mastra/commit/36249818e7cd0b2904142c6b133cc1ceb756ba68), [`aaedaa6`](https://github.com/mastra-ai/mastra/commit/aaedaa634aa7394789952d4f9fe04b1aec8619a1), [`a92384b`](https://github.com/mastra-ai/mastra/commit/a92384bf9093beb9071953292a936ca722370ce5), [`a8f9157`](https://github.com/mastra-ai/mastra/commit/a8f9157fafe38f5acf68e37c8874ebd192ef8e10), [`79fd3b0`](https://github.com/mastra-ai/mastra/commit/79fd3b06a7cf59f7acb4591b9ba0f388d548fd17), [`04ded0b`](https://github.com/mastra-ai/mastra/commit/04ded0b7409b39008a1e4611c412ee80ee20993d), [`f28b72f`](https://github.com/mastra-ai/mastra/commit/f28b72f255a460746f08c73b2a1d336bfc57757b), [`90dca88`](https://github.com/mastra-ai/mastra/commit/90dca88f44f31428a0e585584114b56f0bec477b), [`1874bf2`](https://github.com/mastra-ai/mastra/commit/1874bf2a5ba304f22ffb93f9ec5a9afea000a5a1), [`4e6701a`](https://github.com/mastra-ai/mastra/commit/4e6701a8534e29fad29c7fe4c6787dc1ed56b419), [`a3f8ac0`](https://github.com/mastra-ai/mastra/commit/a3f8ac03c7526248e585f3e4e87b349566dd4797), [`022e6cf`](https://github.com/mastra-ai/mastra/commit/022e6cf06fdc891a6318f16db304be8fe75b7f72), [`d8fb857`](https://github.com/mastra-ai/mastra/commit/d8fb857bda2c23a08e535291a638fbc6e3a4e073), [`6c67158`](https://github.com/mastra-ai/mastra/commit/6c67158a10406adae195887167862d632bb54d64), [`26e684b`](https://github.com/mastra-ai/mastra/commit/26e684b1f152d341c2dca01c5347fea7e8762188), [`d8bfd3d`](https://github.com/mastra-ai/mastra/commit/d8bfd3d502dd9952db66f0c4f53cd04f5c8e71ef), [`ace1e35`](https://github.com/mastra-ai/mastra/commit/ace1e35d5762f96976a2cba958283edda71fcc3b), [`f905746`](https://github.com/mastra-ai/mastra/commit/f905746159def2d386dca516657123f43ef90e24), [`b77f59c`](https://github.com/mastra-ai/mastra/commit/b77f59cc5407b1158a271d579b55514f2ba79145), [`776bb6e`](https://github.com/mastra-ai/mastra/commit/776bb6e2b3ed9ec32e5430332ee756185fcebb68), [`2d0a3b0`](https://github.com/mastra-ai/mastra/commit/2d0a3b06d0880036c0dbd4b1fcf782d1f5115a56), [`ad8e752`](https://github.com/mastra-ai/mastra/commit/ad8e75217bcbb12986e7e77a30cb4af1be93c0fd), [`ba744e5`](https://github.com/mastra-ai/mastra/commit/ba744e5347d7d373b89233f1b8beddb5bdf5b2c3), [`4471372`](https://github.com/mastra-ai/mastra/commit/4471372b0338523a2f57407a90b1d913e68f17cc), [`5131dad`](https://github.com/mastra-ai/mastra/commit/5131dadf8c2db8641030111203db6c16fe3240f2), [`58db748`](https://github.com/mastra-ai/mastra/commit/58db74858beae6ff20ff22786c968386b9d3edcc), [`8c2d516`](https://github.com/mastra-ai/mastra/commit/8c2d5164714a27e720d898da612da6054a88ef91), [`7425858`](https://github.com/mastra-ai/mastra/commit/74258589417e9e91114c64571a67702d2e352b3f), [`0e9a577`](https://github.com/mastra-ai/mastra/commit/0e9a5774151385c93524883e2b1bea40e2a644de), [`fd98055`](https://github.com/mastra-ai/mastra/commit/fd98055302882876b8dc5ae03649a89a72e2ac6c), [`b2c91db`](https://github.com/mastra-ai/mastra/commit/b2c91dbd2d32e18cd114d87301fc3b8182fddb10), [`c111a5b`](https://github.com/mastra-ai/mastra/commit/c111a5bfa2a7a197f30700ce238c84ee799df140), [`a97ba85`](https://github.com/mastra-ai/mastra/commit/a97ba8578a2dc91a16d945276ca8c7a4ad32e38a), [`f6a9762`](https://github.com/mastra-ai/mastra/commit/f6a9762b12ae9dad6a154f73ed3099a2ee472d0c), [`fa5a031`](https://github.com/mastra-ai/mastra/commit/fa5a0316dbd5f68316b48c426fd904d2d80d9045), [`14b2a7c`](https://github.com/mastra-ai/mastra/commit/14b2a7c56da4329f7fd17738056a081663deed46), [`750a4ed`](https://github.com/mastra-ai/mastra/commit/750a4edf7826da9ba7321682912504c60f29712d), [`e5b6877`](https://github.com/mastra-ai/mastra/commit/e5b6877fbdb471485b99019eb50046b44e778aae), [`c236d64`](https://github.com/mastra-ai/mastra/commit/c236d64974c68e6c0f9bf6e3d6442e0184c5f49e), [`fc96794`](https://github.com/mastra-ai/mastra/commit/fc9679466bede4ca3e014aea48a72fd950a13d2a), [`e5b6877`](https://github.com/mastra-ai/mastra/commit/e5b6877fbdb471485b99019eb50046b44e778aae), [`85a26af`](https://github.com/mastra-ai/mastra/commit/85a26af75fe62b7f2d8ac0b56d322798e5ae0616), [`5758ba0`](https://github.com/mastra-ai/mastra/commit/5758ba045b01c407a7414b32dbbdf5480596b31d), [`8271439`](https://github.com/mastra-ai/mastra/commit/8271439b491f5f777590abfda9a0ac7f1e3212c2), [`44e35e4`](https://github.com/mastra-ai/mastra/commit/44e35e47491ad5fd9f771526d5d8c312644000ec), [`7337dac`](https://github.com/mastra-ai/mastra/commit/7337dac8aad8d70e98a4b0c7caa677c01966b53b), [`f51c0af`](https://github.com/mastra-ai/mastra/commit/f51c0afdd1b181b84e294f8613185494a8aaec3c), [`5f70db1`](https://github.com/mastra-ai/mastra/commit/5f70db1f3b5b38a27438d1c153db352d2bc8de30), [`179964b`](https://github.com/mastra-ai/mastra/commit/179964b95aacac31763a4a1aa2f2d1c652aa529d), [`7afee18`](https://github.com/mastra-ai/mastra/commit/7afee18a3d91ce125f08ffd6e2724695e8a68652), [`ca1b2f2`](https://github.com/mastra-ai/mastra/commit/ca1b2f25d7c69c6e90b719baef32ffb1db6c5681), [`12991bd`](https://github.com/mastra-ai/mastra/commit/12991bd0945ca36e13b213ebcbfaf0880d04d44d), [`0ac6a2a`](https://github.com/mastra-ai/mastra/commit/0ac6a2a4ab19f294b5362bcdf9c8ae9e3d8a3ede), [`b8fe2ae`](https://github.com/mastra-ai/mastra/commit/b8fe2aec651efeaad6d607d816565453a341cdef), [`22df9d7`](https://github.com/mastra-ai/mastra/commit/22df9d76651b3b4d513388a7eae8e51dbfb36a1b), [`f54f8b2`](https://github.com/mastra-ai/mastra/commit/f54f8b2df2aa24e1ef4d171c733576e7c62bb1b0), [`f54f8b2`](https://github.com/mastra-ai/mastra/commit/f54f8b2df2aa24e1ef4d171c733576e7c62bb1b0), [`f54f8b2`](https://github.com/mastra-ai/mastra/commit/f54f8b2df2aa24e1ef4d171c733576e7c62bb1b0), [`6309939`](https://github.com/mastra-ai/mastra/commit/63099393563cc177960862c9179c4e2420acac5f), [`f6260f8`](https://github.com/mastra-ai/mastra/commit/f6260f8cc50c21a5d78d47fff4e04e55aca57a08), [`9cb6843`](https://github.com/mastra-ai/mastra/commit/9cb6843a8a39ab2e12498b0c08c9f4cdcefd9cea), [`0971298`](https://github.com/mastra-ai/mastra/commit/0971298317be971ae1c3f0c1d949a31df7d71c7f), [`a0c031c`](https://github.com/mastra-ai/mastra/commit/a0c031ceb671721b6f8557726e216ee81d23612e), [`72cb1e2`](https://github.com/mastra-ai/mastra/commit/72cb1e2b9453f7bb1bd08e4f9aa54da56fa20600), [`a3be51b`](https://github.com/mastra-ai/mastra/commit/a3be51b1a545b45bfb04377699edecbb8a8d79d6), [`bcfb6af`](https://github.com/mastra-ai/mastra/commit/bcfb6af5a61d79f6902e87d3a8fa70283f48705d), [`03868f8`](https://github.com/mastra-ai/mastra/commit/03868f840401865af433040ba7ff90f585dea2e1), [`368149c`](https://github.com/mastra-ai/mastra/commit/368149c27954f6d578d3561cc1801cb415b78aa7), [`fdf475d`](https://github.com/mastra-ai/mastra/commit/fdf475dbc8974e1ae21966e5e96e316a7beebdf7), [`2725bd7`](https://github.com/mastra-ai/mastra/commit/2725bd73fa27f231e30bce7c6a03c651bc15b408), [`9277d8e`](https://github.com/mastra-ai/mastra/commit/9277d8ef26ad2f08bfbae89d78d409fb91c95c8d), [`0611d4a`](https://github.com/mastra-ai/mastra/commit/0611d4a060696da5c3c550b07451d870d4af0f58), [`eb0b702`](https://github.com/mastra-ai/mastra/commit/eb0b702e9939f02073fb1c4dfd7eaa51fde59e0b), [`e41478c`](https://github.com/mastra-ai/mastra/commit/e41478cbb7ab108cf7f704a6f0f4092ec4374e21), [`323b021`](https://github.com/mastra-ai/mastra/commit/323b0212bc57c2b9acaed2716812a873c0fa43ee), [`78b3ef7`](https://github.com/mastra-ai/mastra/commit/78b3ef7cb120f2b366a39d7095ece5f0ec7d3f71), [`0eb8311`](https://github.com/mastra-ai/mastra/commit/0eb8311f9ecf254c96179e99dc145d6df3cccd07), [`ba7b0ea`](https://github.com/mastra-ai/mastra/commit/ba7b0eac045755d39d20dcf3a943ea5f8270b009), [`9b546e2`](https://github.com/mastra-ai/mastra/commit/9b546e2b9dba91d51769a73ce1a0b34d775b144a), [`e8d7f8e`](https://github.com/mastra-ai/mastra/commit/e8d7f8e52da32b05f2e8501c1127128ae1a5d450), [`d93662b`](https://github.com/mastra-ai/mastra/commit/d93662bfee9313c376cff90e910e05ec9b0634ea), [`0e5d045`](https://github.com/mastra-ai/mastra/commit/0e5d045be4ab67d1fba5eeb8125bc2ec43aa9519), [`0e4fa4f`](https://github.com/mastra-ai/mastra/commit/0e4fa4f0604bb2e6e63e5d1d203b2dcadd646a81), [`c397dff`](https://github.com/mastra-ai/mastra/commit/c397dff0ee0662b56f348852ad08aff820239d66), [`92034fa`](https://github.com/mastra-ai/mastra/commit/92034fa2a46a4f45af416c3201752342ead71d89), [`e4cd1d1`](https://github.com/mastra-ai/mastra/commit/e4cd1d13de8bcb14d8d0a8531f7b96fcbb138217), [`4e44e7f`](https://github.com/mastra-ai/mastra/commit/4e44e7f518debb3b0aebc5ad71ea3e4a3902d8c9), [`b03ee08`](https://github.com/mastra-ai/mastra/commit/b03ee089c70c087cdc9d1d0a85aa749621ad5a3c), [`0f1d83f`](https://github.com/mastra-ai/mastra/commit/0f1d83fed073613869d6283adb198b934ef80093), [`7aa0361`](https://github.com/mastra-ai/mastra/commit/7aa036142ca476b1f1e18a220f826e73ca58c38a), [`cd864ca`](https://github.com/mastra-ai/mastra/commit/cd864ca5d1fa6cb3477cb8a87b79070febbb3b6b), [`d95a821`](https://github.com/mastra-ai/mastra/commit/d95a821e903f7883b5fadfee5c7f59809d66cfb8), [`98c7e10`](https://github.com/mastra-ai/mastra/commit/98c7e109fca4995d19d7eb132fdb8411c860b151), [`e35e335`](https://github.com/mastra-ai/mastra/commit/e35e335f19ee0c7c1e03bf247aebd24c3e041459), [`e3678a5`](https://github.com/mastra-ai/mastra/commit/e3678a564cf3bb5922112b4dca65973c5fdc0a92), [`3c2c033`](https://github.com/mastra-ai/mastra/commit/3c2c033aa68cd8cd7e4c630abd7f1bfeb440f457), [`425d383`](https://github.com/mastra-ai/mastra/commit/425d383d4fb15e55e9491b6bdaebb57f2de7cdc8), [`5d8f8b7`](https://github.com/mastra-ai/mastra/commit/5d8f8b78460350d581e8a92412cdfe88b4ce76bc), [`5d5ea03`](https://github.com/mastra-ai/mastra/commit/5d5ea032a4c64cefe5bc217f4cc761a9364ccbf4), [`fae54c5`](https://github.com/mastra-ai/mastra/commit/fae54c57917cd1f527937ca42b5ab7dfe1d55a2a), [`d7c012f`](https://github.com/mastra-ai/mastra/commit/d7c012fcc98a18552e0aef55f9c0d19fccad57da), [`b0f7f91`](https://github.com/mastra-ai/mastra/commit/b0f7f91eb667f15e188b861759b4c4a5761ec233), [`958d170`](https://github.com/mastra-ai/mastra/commit/958d170c218a0e050c0c4807a94ce1f67f00e570), [`ba7d4e5`](https://github.com/mastra-ai/mastra/commit/ba7d4e5c9759a164279c7ebdbe2b7a32ae94b4ce), [`8b36444`](https://github.com/mastra-ai/mastra/commit/8b36444dbbc6916d298015c2586fbbde2e9b265f), [`3f68324`](https://github.com/mastra-ai/mastra/commit/3f68324e72f03bbc7d918d23013f550527f59c40), [`bfd35f6`](https://github.com/mastra-ai/mastra/commit/bfd35f64178f06774c95dabec4a796245cf8a401), [`0b5eaa0`](https://github.com/mastra-ai/mastra/commit/0b5eaa07445a6551481ab6ceadef603b020a099b), [`12407df`](https://github.com/mastra-ai/mastra/commit/12407df9e6bd2f82cd27533bd4a9aa8057b97f2e), [`f122808`](https://github.com/mastra-ai/mastra/commit/f1228088b6f60f6c7ef9db8b9aca70bc5cf9f00c), [`8c05e78`](https://github.com/mastra-ai/mastra/commit/8c05e78b099b26daf4bfa9b229190201c8bf581d), [`9620613`](https://github.com/mastra-ai/mastra/commit/96206136bcc184e6238bd6dd5627fe28254eec0b), [`cc977b4`](https://github.com/mastra-ai/mastra/commit/cc977b4ce7def6727cdd63af3478d2b8b83daf07), [`c36b9e7`](https://github.com/mastra-ai/mastra/commit/c36b9e7129b355211ed9e7a3b7df2d7b81c01c05), [`c82558f`](https://github.com/mastra-ai/mastra/commit/c82558f2e5eedb493afff46f940ab7f3c085d57f), [`100431b`](https://github.com/mastra-ai/mastra/commit/100431b965dba5d32d282cfcd3c0415013cc0eed), [`7a0aea2`](https://github.com/mastra-ai/mastra/commit/7a0aea28af3bcf879a75b5bcdbfc3d471f63c565), [`a0471fe`](https://github.com/mastra-ai/mastra/commit/a0471fefaf92a44b44f5fb23e607fdad087e51f2), [`3012dd4`](https://github.com/mastra-ai/mastra/commit/3012dd424b2329eda78381688f1f48244173e6a2), [`e0077c3`](https://github.com/mastra-ai/mastra/commit/e0077c34070037ac77c264a9d5000a69c0dd2095), [`f9e22cc`](https://github.com/mastra-ai/mastra/commit/f9e22cc6fa264ded4a95ab34dab84b6ce12c2597), [`fed802d`](https://github.com/mastra-ai/mastra/commit/fed802d6e4e395d9ba42a1122c2468a072407b1c), [`6889aa2`](https://github.com/mastra-ai/mastra/commit/6889aa29d661a8892f503e37bc3d8ffe18aa7e37), [`bde069a`](https://github.com/mastra-ai/mastra/commit/bde069ac2f610abd5a09bcdb511ed04f5f01437e), [`7f4a1ca`](https://github.com/mastra-ai/mastra/commit/7f4a1ca724829e0a732eea6afb285f15908df8e9), [`d0251e3`](https://github.com/mastra-ai/mastra/commit/d0251e34973492c60e4dc7614116fcf912739875), [`680d914`](https://github.com/mastra-ai/mastra/commit/680d9141c851e8eb6fcd2d3c3fbadf05a0f1011d), [`ae74f81`](https://github.com/mastra-ai/mastra/commit/ae74f812d75034a90d647739062b9c2ca84b4ed6), [`b23b87b`](https://github.com/mastra-ai/mastra/commit/b23b87b8ab849cdc9f58b297d667c0bbaed0b62f), [`8c90438`](https://github.com/mastra-ai/mastra/commit/8c90438b404d27593927eccc47616aab4a35006e), [`a7bfa1f`](https://github.com/mastra-ai/mastra/commit/a7bfa1ff7c592f368cf34be472c7d89e03b0098b), [`f42951a`](https://github.com/mastra-ai/mastra/commit/f42951afb1d2c2a2148100a54b6ec10d473c9591), [`c8035a4`](https://github.com/mastra-ai/mastra/commit/c8035a49ae2af692d812dace394ac64635f5fd1d), [`1980959`](https://github.com/mastra-ai/mastra/commit/1980959335396f8ee72558689623abf3e205b31b), [`fa409d4`](https://github.com/mastra-ai/mastra/commit/fa409d430b879e45d433497439c0c11d2a3fafd6), [`0876fa8`](https://github.com/mastra-ai/mastra/commit/0876fa827a9685022fb0dc1606cbb673dffcaf95), [`f81d7cb`](https://github.com/mastra-ai/mastra/commit/f81d7cb89f122e1c01729a917c70ca62d6c51216), [`78cbed0`](https://github.com/mastra-ai/mastra/commit/78cbed0e0ed27b74d9b3b767566b21d513cddd53), [`beb81d3`](https://github.com/mastra-ai/mastra/commit/beb81d355b4a8e472ac411f33aa0d4854cb8662b), [`f99e0e5`](https://github.com/mastra-ai/mastra/commit/f99e0e5db6012fbdcd8eac8a32d762b2a1d56b5e), [`16d8f44`](https://github.com/mastra-ai/mastra/commit/16d8f44e3a1486d7319c1baeca6115d37f6c4cea), [`6dc66e6`](https://github.com/mastra-ai/mastra/commit/6dc66e6c69a5d26cd59349a4741fa58a15edf2b9)]:
  - @mastra/core@1.79.0
  - @mastra/discord@1.3.1
  - @mastra/teams@0.1.2
  - @mastra/telegram@0.2.3
  - @mastra/mcp@2.5.0
  - @mastra/slack@1.7.3

## 1.1.0-alpha.5

### Patch Changes

- `@mastra/mcp` and `@mastra/connect` now require `@mastra/core` 1.79.0 or later. Upgrade `@mastra/core` together with them: ([#27674](https://github.com/mastra-ai/mastra/pull/27674))

  ```bash
  # Before: @mastra/core 1.78.x with an older @mastra/mcp
  npm install @mastra/mcp@latest # peer dependency error

  # After
  npm install @mastra/core@latest @mastra/mcp@latest @mastra/connect@latest
  ```

- Updated dependencies [[`a92384b`](https://github.com/mastra-ai/mastra/commit/a92384bf9093beb9071953292a936ca722370ce5), [`a8f9157`](https://github.com/mastra-ai/mastra/commit/a8f9157fafe38f5acf68e37c8874ebd192ef8e10), [`4471372`](https://github.com/mastra-ai/mastra/commit/4471372b0338523a2f57407a90b1d913e68f17cc), [`0e9a577`](https://github.com/mastra-ai/mastra/commit/0e9a5774151385c93524883e2b1bea40e2a644de), [`fa5a031`](https://github.com/mastra-ai/mastra/commit/fa5a0316dbd5f68316b48c426fd904d2d80d9045), [`b8fe2ae`](https://github.com/mastra-ai/mastra/commit/b8fe2aec651efeaad6d607d816565453a341cdef), [`f54f8b2`](https://github.com/mastra-ai/mastra/commit/f54f8b2df2aa24e1ef4d171c733576e7c62bb1b0), [`f54f8b2`](https://github.com/mastra-ai/mastra/commit/f54f8b2df2aa24e1ef4d171c733576e7c62bb1b0), [`f54f8b2`](https://github.com/mastra-ai/mastra/commit/f54f8b2df2aa24e1ef4d171c733576e7c62bb1b0), [`a0c031c`](https://github.com/mastra-ai/mastra/commit/a0c031ceb671721b6f8557726e216ee81d23612e), [`03868f8`](https://github.com/mastra-ai/mastra/commit/03868f840401865af433040ba7ff90f585dea2e1), [`e35e335`](https://github.com/mastra-ai/mastra/commit/e35e335f19ee0c7c1e03bf247aebd24c3e041459), [`f122808`](https://github.com/mastra-ai/mastra/commit/f1228088b6f60f6c7ef9db8b9aca70bc5cf9f00c), [`cc977b4`](https://github.com/mastra-ai/mastra/commit/cc977b4ce7def6727cdd63af3478d2b8b83daf07), [`d0251e3`](https://github.com/mastra-ai/mastra/commit/d0251e34973492c60e4dc7614116fcf912739875), [`16d8f44`](https://github.com/mastra-ai/mastra/commit/16d8f44e3a1486d7319c1baeca6115d37f6c4cea)]:
  - @mastra/core@1.79.0-alpha.12
  - @mastra/mcp@2.5.0-alpha.3

## 1.1.0-alpha.4

### Minor Changes

- Added end-user (per-resource) connections to @mastra/connect. ([#26923](https://github.com/mastra-ai/mastra/pull/26923))

  **Scope tools to an end user**

  `tools()` accepts a new `resourceId` option — a static key or a callback derived per request — so an agent resolves the shared global connections plus that end user's own connections. Every platform call made under a resource scope asserts the key, so one user's connection can never serve another user's request.

  ```ts
  import { tools } from '@mastra/connect';

  // Per-request scoping on an agent:
  new Agent({ tools: ctx => tools({ resourceId: myUserIdFrom(ctx) }) });

  // Static/global usage is unchanged:
  new Agent({ tools: tools({ providers: ['linear'] }) });
  ```

  Calling `tools()` per request is cheap: identical options share one internal snapshot/MCP-client state, with per-resource caching and eviction. The returned resolver is also awaitable, so a dynamic `tools` argument can return it directly.

  **Let end users connect their own accounts**

  A new `userConnectRoutes()` export returns mountable API routes (provider catalog, the caller's connections, connect sessions, status polling, disconnect, and a hosted connect page) gated on the authenticated end user's resource key from `server.auth.mapUserToResourceId`.

  ```ts
  import { Mastra } from '@mastra/core';
  import { userConnectRoutes } from '@mastra/connect';

  export const mastra = new Mastra({
    server: {
      auth: {
        authenticateToken: async token => verifyToken(token),
        mapUserToResourceId: user => user.id,
      },
      apiRoutes: [...userConnectRoutes({ providers: ['linear', 'slack'] })],
    },
  });
  ```

  `credential()` also gains an optional `resourceId` option for asserting a resource-scoped connection's key.

### Patch Changes

- Updated dependencies [[`f1b596e`](https://github.com/mastra-ai/mastra/commit/f1b596e3219bd8721079611c62b92b8f0f6c12d9), [`4e6701a`](https://github.com/mastra-ai/mastra/commit/4e6701a8534e29fad29c7fe4c6787dc1ed56b419), [`f905746`](https://github.com/mastra-ai/mastra/commit/f905746159def2d386dca516657123f43ef90e24), [`72cb1e2`](https://github.com/mastra-ai/mastra/commit/72cb1e2b9453f7bb1bd08e4f9aa54da56fa20600), [`0e5d045`](https://github.com/mastra-ai/mastra/commit/0e5d045be4ab67d1fba5eeb8125bc2ec43aa9519), [`0e4fa4f`](https://github.com/mastra-ai/mastra/commit/0e4fa4f0604bb2e6e63e5d1d203b2dcadd646a81), [`d7c012f`](https://github.com/mastra-ai/mastra/commit/d7c012fcc98a18552e0aef55f9c0d19fccad57da), [`a7bfa1f`](https://github.com/mastra-ai/mastra/commit/a7bfa1ff7c592f368cf34be472c7d89e03b0098b)]:
  - @mastra/core@1.79.0-alpha.11
  - @mastra/mcp@2.5.0-alpha.2

## 1.1.0-alpha.3

### Patch Changes

- Updated dependencies [[`1c9fd9b`](https://github.com/mastra-ai/mastra/commit/1c9fd9bbdd4258c0d86c89cac6ae68c5023a2590), [`934ec13`](https://github.com/mastra-ai/mastra/commit/934ec1315e8ee4b73067864f56a9fcc8105e8512), [`14f17b8`](https://github.com/mastra-ai/mastra/commit/14f17b86e2b162623bb22942c7930c2113a6d8a1), [`915fbe6`](https://github.com/mastra-ai/mastra/commit/915fbe67e974edbeba4dbd3afeaec4d68b34b118), [`44e35e4`](https://github.com/mastra-ai/mastra/commit/44e35e47491ad5fd9f771526d5d8c312644000ec), [`336692a`](https://github.com/mastra-ai/mastra/commit/336692a646e28d24b303eefdb8fdbe64e4b4e801), [`f1c68eb`](https://github.com/mastra-ai/mastra/commit/f1c68eb4ae080d8cbbc694ae580850d8fa94dece), [`97f78c3`](https://github.com/mastra-ai/mastra/commit/97f78c3cf104600887e08e94cc073c973bb53c3b), [`6bfe708`](https://github.com/mastra-ai/mastra/commit/6bfe7087fcc27a08c8cba95a45c5da353188bb9c), [`a3f8ac0`](https://github.com/mastra-ai/mastra/commit/a3f8ac03c7526248e585f3e4e87b349566dd4797), [`26e684b`](https://github.com/mastra-ai/mastra/commit/26e684b1f152d341c2dca01c5347fea7e8762188), [`b77f59c`](https://github.com/mastra-ai/mastra/commit/b77f59cc5407b1158a271d579b55514f2ba79145), [`776bb6e`](https://github.com/mastra-ai/mastra/commit/776bb6e2b3ed9ec32e5430332ee756185fcebb68), [`2d0a3b0`](https://github.com/mastra-ai/mastra/commit/2d0a3b06d0880036c0dbd4b1fcf782d1f5115a56), [`5131dad`](https://github.com/mastra-ai/mastra/commit/5131dadf8c2db8641030111203db6c16fe3240f2), [`58db748`](https://github.com/mastra-ai/mastra/commit/58db74858beae6ff20ff22786c968386b9d3edcc), [`fd98055`](https://github.com/mastra-ai/mastra/commit/fd98055302882876b8dc5ae03649a89a72e2ac6c), [`b2c91db`](https://github.com/mastra-ai/mastra/commit/b2c91dbd2d32e18cd114d87301fc3b8182fddb10), [`c111a5b`](https://github.com/mastra-ai/mastra/commit/c111a5bfa2a7a197f30700ce238c84ee799df140), [`fc96794`](https://github.com/mastra-ai/mastra/commit/fc9679466bede4ca3e014aea48a72fd950a13d2a), [`44e35e4`](https://github.com/mastra-ai/mastra/commit/44e35e47491ad5fd9f771526d5d8c312644000ec), [`7337dac`](https://github.com/mastra-ai/mastra/commit/7337dac8aad8d70e98a4b0c7caa677c01966b53b), [`f51c0af`](https://github.com/mastra-ai/mastra/commit/f51c0afdd1b181b84e294f8613185494a8aaec3c), [`5f70db1`](https://github.com/mastra-ai/mastra/commit/5f70db1f3b5b38a27438d1c153db352d2bc8de30), [`7afee18`](https://github.com/mastra-ai/mastra/commit/7afee18a3d91ce125f08ffd6e2724695e8a68652), [`ca1b2f2`](https://github.com/mastra-ai/mastra/commit/ca1b2f25d7c69c6e90b719baef32ffb1db6c5681), [`6309939`](https://github.com/mastra-ai/mastra/commit/63099393563cc177960862c9179c4e2420acac5f), [`f6260f8`](https://github.com/mastra-ai/mastra/commit/f6260f8cc50c21a5d78d47fff4e04e55aca57a08), [`a3be51b`](https://github.com/mastra-ai/mastra/commit/a3be51b1a545b45bfb04377699edecbb8a8d79d6), [`bcfb6af`](https://github.com/mastra-ai/mastra/commit/bcfb6af5a61d79f6902e87d3a8fa70283f48705d), [`368149c`](https://github.com/mastra-ai/mastra/commit/368149c27954f6d578d3561cc1801cb415b78aa7), [`fdf475d`](https://github.com/mastra-ai/mastra/commit/fdf475dbc8974e1ae21966e5e96e316a7beebdf7), [`2725bd7`](https://github.com/mastra-ai/mastra/commit/2725bd73fa27f231e30bce7c6a03c651bc15b408), [`0611d4a`](https://github.com/mastra-ai/mastra/commit/0611d4a060696da5c3c550b07451d870d4af0f58), [`0eb8311`](https://github.com/mastra-ai/mastra/commit/0eb8311f9ecf254c96179e99dc145d6df3cccd07), [`9b546e2`](https://github.com/mastra-ai/mastra/commit/9b546e2b9dba91d51769a73ce1a0b34d775b144a), [`c397dff`](https://github.com/mastra-ai/mastra/commit/c397dff0ee0662b56f348852ad08aff820239d66), [`b03ee08`](https://github.com/mastra-ai/mastra/commit/b03ee089c70c087cdc9d1d0a85aa749621ad5a3c), [`0f1d83f`](https://github.com/mastra-ai/mastra/commit/0f1d83fed073613869d6283adb198b934ef80093), [`cd864ca`](https://github.com/mastra-ai/mastra/commit/cd864ca5d1fa6cb3477cb8a87b79070febbb3b6b), [`d95a821`](https://github.com/mastra-ai/mastra/commit/d95a821e903f7883b5fadfee5c7f59809d66cfb8), [`b0f7f91`](https://github.com/mastra-ai/mastra/commit/b0f7f91eb667f15e188b861759b4c4a5761ec233), [`958d170`](https://github.com/mastra-ai/mastra/commit/958d170c218a0e050c0c4807a94ce1f67f00e570), [`ba7d4e5`](https://github.com/mastra-ai/mastra/commit/ba7d4e5c9759a164279c7ebdbe2b7a32ae94b4ce), [`8b36444`](https://github.com/mastra-ai/mastra/commit/8b36444dbbc6916d298015c2586fbbde2e9b265f), [`bfd35f6`](https://github.com/mastra-ai/mastra/commit/bfd35f64178f06774c95dabec4a796245cf8a401), [`0b5eaa0`](https://github.com/mastra-ai/mastra/commit/0b5eaa07445a6551481ab6ceadef603b020a099b), [`9620613`](https://github.com/mastra-ai/mastra/commit/96206136bcc184e6238bd6dd5627fe28254eec0b), [`c36b9e7`](https://github.com/mastra-ai/mastra/commit/c36b9e7129b355211ed9e7a3b7df2d7b81c01c05), [`c82558f`](https://github.com/mastra-ai/mastra/commit/c82558f2e5eedb493afff46f940ab7f3c085d57f), [`7a0aea2`](https://github.com/mastra-ai/mastra/commit/7a0aea28af3bcf879a75b5bcdbfc3d471f63c565), [`a0471fe`](https://github.com/mastra-ai/mastra/commit/a0471fefaf92a44b44f5fb23e607fdad087e51f2), [`bde069a`](https://github.com/mastra-ai/mastra/commit/bde069ac2f610abd5a09bcdb511ed04f5f01437e), [`7f4a1ca`](https://github.com/mastra-ai/mastra/commit/7f4a1ca724829e0a732eea6afb285f15908df8e9), [`ae74f81`](https://github.com/mastra-ai/mastra/commit/ae74f812d75034a90d647739062b9c2ca84b4ed6), [`b23b87b`](https://github.com/mastra-ai/mastra/commit/b23b87b8ab849cdc9f58b297d667c0bbaed0b62f), [`c8035a4`](https://github.com/mastra-ai/mastra/commit/c8035a49ae2af692d812dace394ac64635f5fd1d), [`1980959`](https://github.com/mastra-ai/mastra/commit/1980959335396f8ee72558689623abf3e205b31b), [`fa409d4`](https://github.com/mastra-ai/mastra/commit/fa409d430b879e45d433497439c0c11d2a3fafd6), [`78cbed0`](https://github.com/mastra-ai/mastra/commit/78cbed0e0ed27b74d9b3b767566b21d513cddd53), [`f99e0e5`](https://github.com/mastra-ai/mastra/commit/f99e0e5db6012fbdcd8eac8a32d762b2a1d56b5e)]:
  - @mastra/core@1.79.0-alpha.4
  - @mastra/mcp@2.5.0-alpha.1

## 1.1.0-alpha.2

### Minor Changes

- Added a callback form to tools() for per-request options. Pass a function that reads the request context and returns ToolsOptions to vary tool filters and approval policies per request (for example by user role), without losing the snapshot cache: resolutions producing the same options share one cached snapshot with the usual TTL semantics. ([#27160](https://github.com/mastra-ai/mastra/pull/27160))

  **Before** (per-request resolver, re-fetches every request):

  ```ts
  tools: async ctx => {
    const role = ctx.requestContext?.get('role');
    return tools({
      providers: {
        linear: role === 'viewer' ? { allowTools: ['linear_list_*'] } : { requireApproval: ['linear_delete_*'] },
      },
    })(ctx);
  };
  ```

  **After** (one resolver, cache intact):

  ```ts
  tools: tools(ctx => ({
    providers: {
      linear:
        ctx?.requestContext?.get('role') === 'viewer'
          ? { allowTools: ['linear_list_*'] }
          : { requireApproval: ['linear_delete_*'] },
    },
  }));
  ```

### Patch Changes

- **Google Drive** ([#27156](https://github.com/mastra-ai/mastra/pull/27156))

  - Fixed `google_drive_create_folder`, `google_drive_upload_document`, and `google_drive_move_file` failing with 404 errors on shared drives. Agents can now write to team shared drives.
  - Added `google_drive_export_file` for exporting Docs, Sheets, and Slides to PDF and other formats.
  - Added `google_drive_list_revisions` for listing a file's revision history.

  ```ts
  const toolset = await tools({ providers: ['google-drive'] })();

  await toolset.google_drive_export_file.execute({
    fileId: '1Kj3d86Z-Sfd56YP4dImQ-ggMRyP2QZ_BRO33zOO224c',
    mimeType: 'application/pdf',
  });
  ```

  **Fireflies**

  - Fixed `fireflies_get_transcript` failing validation on every transcript. Fireflies returns numeric `speaker_id`, `start_time`, and `end_time` values that the schema only accepted as strings; the tool now accepts and normalizes them.

- Updated dependencies [[`871f3c8`](https://github.com/mastra-ai/mastra/commit/871f3c801640148cffa09474fc9f9032495ddccf), [`aaedaa6`](https://github.com/mastra-ai/mastra/commit/aaedaa634aa7394789952d4f9fe04b1aec8619a1), [`d8bfd3d`](https://github.com/mastra-ai/mastra/commit/d8bfd3d502dd9952db66f0c4f53cd04f5c8e71ef), [`12991bd`](https://github.com/mastra-ai/mastra/commit/12991bd0945ca36e13b213ebcbfaf0880d04d44d), [`323b021`](https://github.com/mastra-ai/mastra/commit/323b0212bc57c2b9acaed2716812a873c0fa43ee), [`4e44e7f`](https://github.com/mastra-ai/mastra/commit/4e44e7f518debb3b0aebc5ad71ea3e4a3902d8c9), [`3c2c033`](https://github.com/mastra-ai/mastra/commit/3c2c033aa68cd8cd7e4c630abd7f1bfeb440f457), [`12407df`](https://github.com/mastra-ai/mastra/commit/12407df9e6bd2f82cd27533bd4a9aa8057b97f2e), [`6889aa2`](https://github.com/mastra-ai/mastra/commit/6889aa29d661a8892f503e37bc3d8ffe18aa7e37)]:
  - @mastra/core@1.79.0-alpha.2

## 1.1.0-alpha.1

### Minor Changes

- Added Microsoft Teams as a supported Connect channel. When MASTRA_ENCRYPTION_KEY is unset, the Teams install store is encrypted with a key derived from the platform access token and a warning is logged; projects without a Teams connection are unaffected. ([#27094](https://github.com/mastra-ai/mastra/pull/27094))

### Patch Changes

- Fixed project-level Connect activity showing empty on the Mastra platform. @mastra/connect now sends its configured project id (MASTRA_PROJECT_ID or the projectId option) with every proxied provider request, so the platform can attribute tool and channel activity to the right project. ([#26932](https://github.com/mastra-ai/mastra/pull/26932))

  ```typescript
  import { tools } from '@mastra/connect';

  // Uses MASTRA_PROJECT_ID by default; pass projectId to override.
  const agentTools = tools({ projectId: 'proj_123' });
  ```

- Updated dependencies [[`48bee02`](https://github.com/mastra-ai/mastra/commit/48bee02e1a5cef20f4da67720191d5e85cdca13c), [`d93662b`](https://github.com/mastra-ai/mastra/commit/d93662bfee9313c376cff90e910e05ec9b0634ea), [`1874bf2`](https://github.com/mastra-ai/mastra/commit/1874bf2a5ba304f22ffb93f9ec5a9afea000a5a1), [`8c2d516`](https://github.com/mastra-ai/mastra/commit/8c2d5164714a27e720d898da612da6054a88ef91), [`14b2a7c`](https://github.com/mastra-ai/mastra/commit/14b2a7c56da4329f7fd17738056a081663deed46), [`eb0b702`](https://github.com/mastra-ai/mastra/commit/eb0b702e9939f02073fb1c4dfd7eaa51fde59e0b), [`d93662b`](https://github.com/mastra-ai/mastra/commit/d93662bfee9313c376cff90e910e05ec9b0634ea), [`425d383`](https://github.com/mastra-ai/mastra/commit/425d383d4fb15e55e9491b6bdaebb57f2de7cdc8), [`5d8f8b7`](https://github.com/mastra-ai/mastra/commit/5d8f8b78460350d581e8a92412cdfe88b4ce76bc), [`8c90438`](https://github.com/mastra-ai/mastra/commit/8c90438b404d27593927eccc47616aab4a35006e), [`6dc66e6`](https://github.com/mastra-ai/mastra/commit/6dc66e6c69a5d26cd59349a4741fa58a15edf2b9)]:
  - @mastra/core@1.79.0-alpha.1
  - @mastra/teams@0.1.2-alpha.1

## 1.0.4-alpha.0

### Patch Changes

- Bump for npm ([#27221](https://github.com/mastra-ai/mastra/pull/27221))

- Updated dependencies [[`9b60f12`](https://github.com/mastra-ai/mastra/commit/9b60f12b13b28c9664a839aef435e6d10898644d), [`f885386`](https://github.com/mastra-ai/mastra/commit/f885386b79be0e4d784067b0e26608971e0cc788), [`f6a9762`](https://github.com/mastra-ai/mastra/commit/f6a9762b12ae9dad6a154f73ed3099a2ee472d0c), [`fae54c5`](https://github.com/mastra-ai/mastra/commit/fae54c57917cd1f527937ca42b5ab7dfe1d55a2a)]:
  - @mastra/core@1.78.1-alpha.0
  - @mastra/discord@1.3.1-alpha.0
  - @mastra/slack@1.7.3-alpha.0
  - @mastra/teams@0.1.2-alpha.0
  - @mastra/telegram@0.2.3-alpha.0
  - @mastra/mcp@2.4.2-alpha.0

## 1.0.3

### Patch Changes

- Updated dependencies [[`0b1ea6c`](https://github.com/mastra-ai/mastra/commit/0b1ea6ca6266158316defb522feb3d2f9bf33174), [`bed1ccc`](https://github.com/mastra-ai/mastra/commit/bed1cccea5817d68faa42a15fda3a0b329f70680), [`a9b85ba`](https://github.com/mastra-ai/mastra/commit/a9b85ba48a2542c568d91f3032464057227d55dc), [`6f50db8`](https://github.com/mastra-ai/mastra/commit/6f50db8a3e0a673c6e094229e3d18e2b8dbb99f7), [`f28c44e`](https://github.com/mastra-ai/mastra/commit/f28c44ed98a87c6078a3e3e9ef2b197d97f97956), [`3ddf32d`](https://github.com/mastra-ai/mastra/commit/3ddf32da0e6eaffd1e5da33105bf245b6e56a117), [`03646c5`](https://github.com/mastra-ai/mastra/commit/03646c587b915ced4c9fad3189391909a296f441), [`02e2eae`](https://github.com/mastra-ai/mastra/commit/02e2eae3aee1c5b5b9c807a6a3389b88eca1440c), [`7b08a87`](https://github.com/mastra-ai/mastra/commit/7b08a876b1060cf6842c61ed8af0eaa93e1310c4), [`5d82145`](https://github.com/mastra-ai/mastra/commit/5d82145ae3cc591eb5cdafd4af5977c36fec5c01), [`7e4b680`](https://github.com/mastra-ai/mastra/commit/7e4b68035c3e62a4fcf981afce9b02ecf65ddcf5), [`032a92d`](https://github.com/mastra-ai/mastra/commit/032a92d661696b3620ce45f4a0b1de60f0a6c068), [`1c9cb41`](https://github.com/mastra-ai/mastra/commit/1c9cb4151c3addfdf689ee1dd9d3a013c7342e25), [`460b600`](https://github.com/mastra-ai/mastra/commit/460b600abe3b7563537cfb8a676d649c638a9190), [`2362057`](https://github.com/mastra-ai/mastra/commit/2362057cedc6b90b9fd71c424df40eedf3a4ecf3), [`9daf547`](https://github.com/mastra-ai/mastra/commit/9daf547f810df721eaca9c9dafc18f8ce1727b77), [`5faebef`](https://github.com/mastra-ai/mastra/commit/5faebef77012b31d2062e266a27718ca35ac738d), [`2eefb56`](https://github.com/mastra-ai/mastra/commit/2eefb565fd524acbc5105ddecd9d4f2a0f1deb2f), [`f738a12`](https://github.com/mastra-ai/mastra/commit/f738a120225329f619211756d69f164a3f434c5d), [`4c29655`](https://github.com/mastra-ai/mastra/commit/4c296551a79bebc6a40fddcf2409824f601e6c43), [`843d441`](https://github.com/mastra-ai/mastra/commit/843d4411284c3b96953edebd2c22c3ac9556bac2), [`33eb344`](https://github.com/mastra-ai/mastra/commit/33eb344ebfe918d032e3ad1e410788d4c8bc6526), [`6155190`](https://github.com/mastra-ai/mastra/commit/6155190d2436d5e93e21f6a875d8c4306c8043ff), [`5d12fbf`](https://github.com/mastra-ai/mastra/commit/5d12fbfcd756e5f5b0cae53e45a486a64ad102f5), [`eb71f8c`](https://github.com/mastra-ai/mastra/commit/eb71f8c3abbe9aa40375f898fce60f555ef9ebf3), [`6ea5f80`](https://github.com/mastra-ai/mastra/commit/6ea5f80919ae4ebc3e3fbba29390da74f043c69a), [`35fbdce`](https://github.com/mastra-ai/mastra/commit/35fbdce6de71332246dd6d9b4a5ecba2d87fb6cc), [`e496762`](https://github.com/mastra-ai/mastra/commit/e49676258181017f50eb5739d4a97c0da7317dd9), [`d7bd3cd`](https://github.com/mastra-ai/mastra/commit/d7bd3cda0fb2e46c68d164af2e0cb1815be03572), [`cb015a1`](https://github.com/mastra-ai/mastra/commit/cb015a1be6560cbaf4deaef219cb02e63b263bc3), [`9cf0fe4`](https://github.com/mastra-ai/mastra/commit/9cf0fe4731d6186be20c890dba27ba3a2c134f5e), [`c09fb4b`](https://github.com/mastra-ai/mastra/commit/c09fb4b5758114c8c57d0af48cbe6dfdfe9dde90), [`b2dd0c6`](https://github.com/mastra-ai/mastra/commit/b2dd0c6333691467e61406ac920eb6f861db6bc0), [`ad16eae`](https://github.com/mastra-ai/mastra/commit/ad16eae7eec9af386c9eee81f4f30ef65d0df48b), [`d99fa30`](https://github.com/mastra-ai/mastra/commit/d99fa305e0baa00fb2064283658c10e00b95bf10)]:
  - @mastra/core@1.78.0
  - @mastra/mcp@2.4.1

## 1.0.3-alpha.0

### Patch Changes

- Updated dependencies [[`bed1ccc`](https://github.com/mastra-ai/mastra/commit/bed1cccea5817d68faa42a15fda3a0b329f70680), [`02e2eae`](https://github.com/mastra-ai/mastra/commit/02e2eae3aee1c5b5b9c807a6a3389b88eca1440c), [`5faebef`](https://github.com/mastra-ai/mastra/commit/5faebef77012b31d2062e266a27718ca35ac738d), [`b2dd0c6`](https://github.com/mastra-ai/mastra/commit/b2dd0c6333691467e61406ac920eb6f861db6bc0), [`ad16eae`](https://github.com/mastra-ai/mastra/commit/ad16eae7eec9af386c9eee81f4f30ef65d0df48b)]:
  - @mastra/core@1.78.0-alpha.1
  - @mastra/mcp@2.4.1-alpha.0

## 1.0.2

### Patch Changes

- Jira tool errors now include the human-readable message from `errorMessages[]` and field-level `errors` maps, and GitHub-style `{ message }` error bodies surface their message instead of a bare status code. ([#26762](https://github.com/mastra-ai/mastra/pull/26762))

- Fixed Linear tool calls failing on valid API responses: attachment tools now accept null creator emails, and cycle/project tools report GraphQL errors instead of crashing on validation. Fireflies transcript tools now handle `action_items` returned as either an array or a newline-joined string. ([#26516](https://github.com/mastra-ai/mastra/pull/26516))

- `@mastra/connect` now requires `@mastra/core` 1.76.0 or later, matching the `@mastra/mcp` version it depends on. ([#26059](https://github.com/mastra-ai/mastra/pull/26059))

- Updated dependencies [[`54e9dc3`](https://github.com/mastra-ai/mastra/commit/54e9dc3ed0615ee84a6526395a9fefe17320fe7e), [`f8c0ce2`](https://github.com/mastra-ai/mastra/commit/f8c0ce2646427327b63c05d2eb09e76a3b04133e), [`eaa9d12`](https://github.com/mastra-ai/mastra/commit/eaa9d12407f4962e94e0d5cd49a643e6e317d60a), [`5a70664`](https://github.com/mastra-ai/mastra/commit/5a7066478c1924a6e9a94e1ba3210f9b67a35535), [`3504acd`](https://github.com/mastra-ai/mastra/commit/3504acdb2833b71db61dc9387c0f25f3cd0a3070), [`59164cb`](https://github.com/mastra-ai/mastra/commit/59164cb7f8b298e28e13305b0273ed2ef7f1d9e1), [`2a1bb80`](https://github.com/mastra-ai/mastra/commit/2a1bb80305bca1859504287e1a09f43c8a014330), [`4df792b`](https://github.com/mastra-ai/mastra/commit/4df792b5b9146b5a2d6726193ee82d9db31180a4), [`0017956`](https://github.com/mastra-ai/mastra/commit/001795671cf329997bee74541f5de9056e6b1cec), [`aa00f41`](https://github.com/mastra-ai/mastra/commit/aa00f41855e8d6802546f613ffec1669e03409fc), [`36fc7ea`](https://github.com/mastra-ai/mastra/commit/36fc7eabf79ca70bd489e4022eb39a3d8382ace5), [`2ec9c07`](https://github.com/mastra-ai/mastra/commit/2ec9c07eddb142c965f1201f5c6e5dbb288405f9), [`e384817`](https://github.com/mastra-ai/mastra/commit/e3848177f2a0051ea1469a06fb6502164bfada7c), [`519e97f`](https://github.com/mastra-ai/mastra/commit/519e97f624a15362fec7b143dea4eabcff556712), [`e384817`](https://github.com/mastra-ai/mastra/commit/e3848177f2a0051ea1469a06fb6502164bfada7c), [`821b8d4`](https://github.com/mastra-ai/mastra/commit/821b8d4253dcac5d8cf886994884e4645899bedc), [`878e0e2`](https://github.com/mastra-ai/mastra/commit/878e0e2f5adf9669158c7a8a8d67cd8809633c24), [`aea91e7`](https://github.com/mastra-ai/mastra/commit/aea91e7f3a4fb066bfda96dca670d7d2a766d770), [`380e9f5`](https://github.com/mastra-ai/mastra/commit/380e9f57ea9ba7c37950b989d145b70c03a09a6c), [`4029a96`](https://github.com/mastra-ai/mastra/commit/4029a964848512399f27bca283915d49fd106717), [`8dc4d65`](https://github.com/mastra-ai/mastra/commit/8dc4d65b34aad280c4f6ab265162c4846face7e3), [`ca92c02`](https://github.com/mastra-ai/mastra/commit/ca92c02696427baad81dd7a61b049ef37c332452), [`3504acd`](https://github.com/mastra-ai/mastra/commit/3504acdb2833b71db61dc9387c0f25f3cd0a3070), [`5bb6d71`](https://github.com/mastra-ai/mastra/commit/5bb6d711680d17370eacdcdab105e5af69202c5f), [`dab6849`](https://github.com/mastra-ai/mastra/commit/dab6849945ab2a0e4c946f5b31fb6f41b2c1cd7d), [`da87b0a`](https://github.com/mastra-ai/mastra/commit/da87b0a1629d5ffc980b434f70fe60f9445ddb1c), [`182f097`](https://github.com/mastra-ai/mastra/commit/182f09745783aa83e42131307085ecf913cfbc38), [`d9da0da`](https://github.com/mastra-ai/mastra/commit/d9da0da5e5d36023469b527f7be55c017634b186), [`097f002`](https://github.com/mastra-ai/mastra/commit/097f00297b0d46aa304eba3a7203248e21d1a70a), [`958bdc9`](https://github.com/mastra-ai/mastra/commit/958bdc942aa78f00c9ec25f8adfb8e14a0dd4fd9), [`4659a11`](https://github.com/mastra-ai/mastra/commit/4659a1130842f07364d4778aa360f3cb7877679d), [`aa00f41`](https://github.com/mastra-ai/mastra/commit/aa00f41855e8d6802546f613ffec1669e03409fc), [`5227c95`](https://github.com/mastra-ai/mastra/commit/5227c95d54d0b4846220530450063f259797b587), [`226823f`](https://github.com/mastra-ai/mastra/commit/226823ffde55e2dcce01f2111a6a35be3f2c9b85), [`67a6b30`](https://github.com/mastra-ai/mastra/commit/67a6b30769f041244f75f9093a181cdf38e1f2e7), [`7236b47`](https://github.com/mastra-ai/mastra/commit/7236b472bca9bbc9dddba53f683b15c271350183)]:
  - @mastra/core@1.77.0
  - @mastra/mcp@2.4.0

## 1.0.2-alpha.0

### Patch Changes

- Jira tool errors now include the human-readable message from `errorMessages[]` and field-level `errors` maps, and GitHub-style `{ message }` error bodies surface their message instead of a bare status code. ([#26762](https://github.com/mastra-ai/mastra/pull/26762))

- Fixed Linear tool calls failing on valid API responses: attachment tools now accept null creator emails, and cycle/project tools report GraphQL errors instead of crashing on validation. Fireflies transcript tools now handle `action_items` returned as either an array or a newline-joined string. ([#26516](https://github.com/mastra-ai/mastra/pull/26516))

- `@mastra/connect` now requires `@mastra/core` 1.76.0 or later, matching the `@mastra/mcp` version it depends on. ([#26059](https://github.com/mastra-ai/mastra/pull/26059))

- Updated dependencies [[`3504acd`](https://github.com/mastra-ai/mastra/commit/3504acdb2833b71db61dc9387c0f25f3cd0a3070), [`e384817`](https://github.com/mastra-ai/mastra/commit/e3848177f2a0051ea1469a06fb6502164bfada7c), [`e384817`](https://github.com/mastra-ai/mastra/commit/e3848177f2a0051ea1469a06fb6502164bfada7c), [`821b8d4`](https://github.com/mastra-ai/mastra/commit/821b8d4253dcac5d8cf886994884e4645899bedc), [`878e0e2`](https://github.com/mastra-ai/mastra/commit/878e0e2f5adf9669158c7a8a8d67cd8809633c24), [`3504acd`](https://github.com/mastra-ai/mastra/commit/3504acdb2833b71db61dc9387c0f25f3cd0a3070), [`5bb6d71`](https://github.com/mastra-ai/mastra/commit/5bb6d711680d17370eacdcdab105e5af69202c5f), [`dab6849`](https://github.com/mastra-ai/mastra/commit/dab6849945ab2a0e4c946f5b31fb6f41b2c1cd7d), [`5227c95`](https://github.com/mastra-ai/mastra/commit/5227c95d54d0b4846220530450063f259797b587)]:
  - @mastra/mcp@2.4.0-alpha.0
  - @mastra/core@1.77.0-alpha.1

## 1.0.1

### Patch Changes

- Added search tools so agents can find records directly instead of paging through full listings: `slack_search_channels` (find channels by name), `github_search_issues`, `github_search_repositories`, `github_search_code`, `hubspot_search_contacts`, `discord_search_members`, and `stripe_search_customers`. ([#26271](https://github.com/mastra-ai/mastra/pull/26271))

  ```ts
  const tools = await mastra.tools();
  // Find a channel without paging conversations.list manually
  await tools.slack_search_channels.execute({ query: 'eng-platform' }, { requestContext });
  // Search issues and PRs with GitHub's query syntax
  await tools.github_search_issues.execute({ q: 'repo:mastra-ai/mastra is:open label:bug' }, { requestContext });
  ```

- Updated dependencies [[`908f923`](https://github.com/mastra-ai/mastra/commit/908f92340e14f776d7a69edab244d0ae3cefe057), [`b196f30`](https://github.com/mastra-ai/mastra/commit/b196f30602005325e95bde29a9b7676aeea14c42), [`a65d0c7`](https://github.com/mastra-ai/mastra/commit/a65d0c788824081f36ccd95078a8d1214ff687c4), [`4b8f1d7`](https://github.com/mastra-ai/mastra/commit/4b8f1d74adb2b1742fd10ebb1d24e863329075aa), [`9a511a4`](https://github.com/mastra-ai/mastra/commit/9a511a4ff5ac8349f4d4b64b0f432576fa3c8656), [`2233844`](https://github.com/mastra-ai/mastra/commit/223384452984718e16fc660d29f0d5d93a1ebaf2), [`eec3388`](https://github.com/mastra-ai/mastra/commit/eec3388f29248ecb71724e8ca0a9afef7a522629), [`eec3388`](https://github.com/mastra-ai/mastra/commit/eec3388f29248ecb71724e8ca0a9afef7a522629), [`cca0f8a`](https://github.com/mastra-ai/mastra/commit/cca0f8a543eca15c24be21c8ee43dc46fb7aefae), [`20f7f87`](https://github.com/mastra-ai/mastra/commit/20f7f878953cb0965962d1e83a463be5e4ba2c26), [`65b62c0`](https://github.com/mastra-ai/mastra/commit/65b62c04c28267ab81f7d6b92ed29ce0ef46671b), [`d4e6c7f`](https://github.com/mastra-ai/mastra/commit/d4e6c7fffdef836fc44276509596e78d7d785729), [`b801545`](https://github.com/mastra-ai/mastra/commit/b80154540bf557de296bcb6f068b5117b5d84ef9), [`ed0e355`](https://github.com/mastra-ai/mastra/commit/ed0e355205da51bac4d11b7a9553c95ef1f505f4), [`b93ce2e`](https://github.com/mastra-ai/mastra/commit/b93ce2ee034c6a0be511b717e1e043e875dca677), [`ddb53f2`](https://github.com/mastra-ai/mastra/commit/ddb53f26142ccf6177dec5392b6dc867ce177d15), [`42a3c74`](https://github.com/mastra-ai/mastra/commit/42a3c748085fee95d4e38e42a4ccbce891ce3e3f), [`21eaa20`](https://github.com/mastra-ai/mastra/commit/21eaa208834ae36721324700023f88cec7cf5c01), [`4580309`](https://github.com/mastra-ai/mastra/commit/45803095e2aed7bf58d878eb206a767b9b0e2489), [`06e428d`](https://github.com/mastra-ai/mastra/commit/06e428d80ccbc54bb74eb6bd6f01a7fd4eddc45f), [`d0db35e`](https://github.com/mastra-ai/mastra/commit/d0db35e00be93f1339525188c102f73dea5867d8), [`b48ddcc`](https://github.com/mastra-ai/mastra/commit/b48ddcc7768c76f02d1dd4ed0f21d417a8b21418), [`578d2c4`](https://github.com/mastra-ai/mastra/commit/578d2c41fc83b13efd88165ff0105904434a6db4), [`b875985`](https://github.com/mastra-ai/mastra/commit/b87598584f0f2b008242ed1f458b7f72ba6d42d1), [`cf6446c`](https://github.com/mastra-ai/mastra/commit/cf6446cae036784bd6802e4bcca8f3cf34a9ca9f), [`a8f39b6`](https://github.com/mastra-ai/mastra/commit/a8f39b629d8bcd6659b61bf71bd5a5dd2f38ed12), [`34844fc`](https://github.com/mastra-ai/mastra/commit/34844fcc7aeff1ae867c0aeedcd990caa520c418), [`04a2433`](https://github.com/mastra-ai/mastra/commit/04a2433d8e533010e23c3af84421d52bd0b3a908), [`85cfc88`](https://github.com/mastra-ai/mastra/commit/85cfc88fc5f196ef97cd2334441cd30cac99bce1), [`f2073f6`](https://github.com/mastra-ai/mastra/commit/f2073f6f2fff59ffca7eeac67579093454a0e761), [`46bb6b2`](https://github.com/mastra-ai/mastra/commit/46bb6b29dd83cabb09cf720dd8a3655860bf5858), [`2bf5b78`](https://github.com/mastra-ai/mastra/commit/2bf5b78761af6606b42ae2e085722eb50cdbc839), [`dc28dbd`](https://github.com/mastra-ai/mastra/commit/dc28dbd89f7afa455a1985c7909adf42ddd6bd48), [`25b8b60`](https://github.com/mastra-ai/mastra/commit/25b8b6074cbb5f0c744e4edb4ce0c5ee1f3771d6), [`41bf075`](https://github.com/mastra-ai/mastra/commit/41bf0759e486ff7eb078ff9d83d532e086a16039), [`73e6b7c`](https://github.com/mastra-ai/mastra/commit/73e6b7c18ee19fbb31c6f9bad4ce23c16212876b), [`68fa51c`](https://github.com/mastra-ai/mastra/commit/68fa51cf57ee7a3b0914d5381870b60e81f0647e), [`faf79ea`](https://github.com/mastra-ai/mastra/commit/faf79ea0d1aa7b2265b070f5323339fa275ebb49), [`b801545`](https://github.com/mastra-ai/mastra/commit/b80154540bf557de296bcb6f068b5117b5d84ef9), [`a1793d7`](https://github.com/mastra-ai/mastra/commit/a1793d7d077ed450125628ede812897ecbf08c4c), [`3645c3d`](https://github.com/mastra-ai/mastra/commit/3645c3d67e0c1f40005035911103deba381d246a), [`a9c8af5`](https://github.com/mastra-ai/mastra/commit/a9c8af5b6b2449e4127ab30b662e79ac025cc4f0), [`028dc61`](https://github.com/mastra-ai/mastra/commit/028dc61f4802fad472603df1538c4ca126f8680f), [`e5688d2`](https://github.com/mastra-ai/mastra/commit/e5688d2945aff1e867eb8b9fc5f25393d6579216), [`1211fcf`](https://github.com/mastra-ai/mastra/commit/1211fcf499acbda22ca8d399ae820789c69609f2), [`a1c0020`](https://github.com/mastra-ai/mastra/commit/a1c002066736e54a4b07c03968b0df19cf1afb03), [`c0540d2`](https://github.com/mastra-ai/mastra/commit/c0540d2dfccec3470eed3cab539221557abd1fc5), [`297e55e`](https://github.com/mastra-ai/mastra/commit/297e55ea3d0eef280c3776bec401584ce3c2bff2), [`e995603`](https://github.com/mastra-ai/mastra/commit/e995603f64d4f03d234e7f53cc3ab03d9dfea502), [`2f0c604`](https://github.com/mastra-ai/mastra/commit/2f0c604b802068a063689fec4d0db91daa80d7c9), [`85636a2`](https://github.com/mastra-ai/mastra/commit/85636a2341aca229feb83c72b730a0d50f2f1753), [`eec3388`](https://github.com/mastra-ai/mastra/commit/eec3388f29248ecb71724e8ca0a9afef7a522629), [`2ef4283`](https://github.com/mastra-ai/mastra/commit/2ef428340d1eda6c6c8cfba4b90a43b88739f098), [`d45b854`](https://github.com/mastra-ai/mastra/commit/d45b854640e9b3d7fe7434061be988359ac2f470), [`b801545`](https://github.com/mastra-ai/mastra/commit/b80154540bf557de296bcb6f068b5117b5d84ef9), [`a7404f9`](https://github.com/mastra-ai/mastra/commit/a7404f965b811a0eef35d41a5e69c91187eb0cf6), [`5068168`](https://github.com/mastra-ai/mastra/commit/50681683948fd55928d029a63f0de7e56976e1f4), [`956901a`](https://github.com/mastra-ai/mastra/commit/956901a36b84a85f3985d9e5956494749b7ea72c), [`92004fd`](https://github.com/mastra-ai/mastra/commit/92004fd001edd2a0647f2531e0daf76a5825fc00), [`b389368`](https://github.com/mastra-ai/mastra/commit/b389368b0574a6a575a5835a11fc41437b78b842), [`6c9ad80`](https://github.com/mastra-ai/mastra/commit/6c9ad808c8503e812a72a48827ce425b9e78970f), [`eec3388`](https://github.com/mastra-ai/mastra/commit/eec3388f29248ecb71724e8ca0a9afef7a522629), [`eda5b00`](https://github.com/mastra-ai/mastra/commit/eda5b0081bdc49cc17ac8fc1267fccabb5e7a33f), [`838fd4b`](https://github.com/mastra-ai/mastra/commit/838fd4b1526c5385424d8e147d3d1d37137f6a13), [`eec3388`](https://github.com/mastra-ai/mastra/commit/eec3388f29248ecb71724e8ca0a9afef7a522629), [`835e2cd`](https://github.com/mastra-ai/mastra/commit/835e2cdba8dbef6848f18bb73bbb8aa9dad6dddf), [`65b62c0`](https://github.com/mastra-ai/mastra/commit/65b62c04c28267ab81f7d6b92ed29ce0ef46671b), [`0fca057`](https://github.com/mastra-ai/mastra/commit/0fca05756ac8409494d54c70106db2ef7dfc81fc), [`57c3117`](https://github.com/mastra-ai/mastra/commit/57c3117dd4d0dd0ad0835edb1bf410b6ec76fba0), [`9db8229`](https://github.com/mastra-ai/mastra/commit/9db8229bc7c30133fb1c085f710f1fbf94e5d335), [`7a96951`](https://github.com/mastra-ai/mastra/commit/7a96951771a6aab850ceafefc73afe684ef24b21), [`a3f884c`](https://github.com/mastra-ai/mastra/commit/a3f884c6fa230f9c75049f7105df5f1429fa406e), [`e89310a`](https://github.com/mastra-ai/mastra/commit/e89310a8db29a663a85c6a31a8c376cc8f59c129), [`7c0cf99`](https://github.com/mastra-ai/mastra/commit/7c0cf997ab2306a176aa84fe6f611574721120c3), [`46bb6b2`](https://github.com/mastra-ai/mastra/commit/46bb6b29dd83cabb09cf720dd8a3655860bf5858), [`a3269cd`](https://github.com/mastra-ai/mastra/commit/a3269cd4b92683780591ca782be491834787b861), [`152679c`](https://github.com/mastra-ai/mastra/commit/152679c4b74de8be29e5d932f6c4b35e79397516), [`18afca3`](https://github.com/mastra-ai/mastra/commit/18afca34ba6ab013152da61b2017dc443c2aa08b), [`b6b3f49`](https://github.com/mastra-ai/mastra/commit/b6b3f49d35ce62b584d9753361a7db7c15045801), [`a2d52e1`](https://github.com/mastra-ai/mastra/commit/a2d52e1d6a1542e3eb994853145ffd113fd02c2f), [`3a7e3d0`](https://github.com/mastra-ai/mastra/commit/3a7e3d01211a7ad5696b242f033cd1a30b06912e), [`436ea9d`](https://github.com/mastra-ai/mastra/commit/436ea9d4fb8146250bb106fd0f0200ea1cfd47d5), [`a7a34bf`](https://github.com/mastra-ai/mastra/commit/a7a34bfcc2235daa6229d6783b3ad1a2eaa25c56), [`65b62c0`](https://github.com/mastra-ai/mastra/commit/65b62c04c28267ab81f7d6b92ed29ce0ef46671b), [`eec3388`](https://github.com/mastra-ai/mastra/commit/eec3388f29248ecb71724e8ca0a9afef7a522629), [`4416137`](https://github.com/mastra-ai/mastra/commit/4416137e6b9368c11fcb31edba3d1937cfe61a40), [`678e1c3`](https://github.com/mastra-ai/mastra/commit/678e1c36f9118165c3315c2fd739334d9138eff4), [`f2243ae`](https://github.com/mastra-ai/mastra/commit/f2243ae5e0d183fdbb8c8f3ff81fa86d32036a6c), [`70d59a9`](https://github.com/mastra-ai/mastra/commit/70d59a97fb2a5953c5853bf5f5fdfdc02d2337e7), [`eec3388`](https://github.com/mastra-ai/mastra/commit/eec3388f29248ecb71724e8ca0a9afef7a522629), [`005161a`](https://github.com/mastra-ai/mastra/commit/005161a90ac9a8d25a4f9b1edc95c139e5d295d9), [`14f9341`](https://github.com/mastra-ai/mastra/commit/14f934145150a2531abfc1c36d03909fd05b5c56), [`b329f0d`](https://github.com/mastra-ai/mastra/commit/b329f0d45ce719acdd8926263269de6c91e31305), [`539d0e6`](https://github.com/mastra-ai/mastra/commit/539d0e638c9eaa3b71d99df067061af4ddbb2045), [`46bb6b2`](https://github.com/mastra-ai/mastra/commit/46bb6b29dd83cabb09cf720dd8a3655860bf5858), [`c7283d7`](https://github.com/mastra-ai/mastra/commit/c7283d715d9c8a7f3d3afd904f402ea0d4d843c4), [`7cb014d`](https://github.com/mastra-ai/mastra/commit/7cb014d3bdd96739c4bd7ad968af34c6a88ced7e), [`fe99f41`](https://github.com/mastra-ai/mastra/commit/fe99f41ea293a172da840c89a782d13a7c7a7709), [`eec3388`](https://github.com/mastra-ai/mastra/commit/eec3388f29248ecb71724e8ca0a9afef7a522629), [`9f4ab32`](https://github.com/mastra-ai/mastra/commit/9f4ab3242bd686ff43c871fedeede1ed21260dbf), [`2558c00`](https://github.com/mastra-ai/mastra/commit/2558c00b338025de29f778ca72b6bd05e5726349), [`2f14b26`](https://github.com/mastra-ai/mastra/commit/2f14b267b06da7255ef7c131f1138993c39bd733), [`590d6ca`](https://github.com/mastra-ai/mastra/commit/590d6ca9fa6ccf8b55dcf2e98da080ee1a348f67), [`1511a1d`](https://github.com/mastra-ai/mastra/commit/1511a1d65d9e2ccc08b4d6746f8e8053fc48549e), [`f431c23`](https://github.com/mastra-ai/mastra/commit/f431c2321cf186f09565c42ddba33ee40cb96b6d), [`ea7ca75`](https://github.com/mastra-ai/mastra/commit/ea7ca755a470f026606949567da32e69969ef16c), [`a831a8b`](https://github.com/mastra-ai/mastra/commit/a831a8be6b92cf7a549e7b9d851f3c4295d4431b), [`436ea9d`](https://github.com/mastra-ai/mastra/commit/436ea9d4fb8146250bb106fd0f0200ea1cfd47d5), [`cfaeff3`](https://github.com/mastra-ai/mastra/commit/cfaeff3e03d6743682a8db0c1c30c2dab11b3171), [`180bdc5`](https://github.com/mastra-ai/mastra/commit/180bdc5398e253ffae7eaff6330409d7f5254f8b), [`45a1ab7`](https://github.com/mastra-ai/mastra/commit/45a1ab7f300637be9d5b953d82b58f77b64c1b56), [`70d59a9`](https://github.com/mastra-ai/mastra/commit/70d59a97fb2a5953c5853bf5f5fdfdc02d2337e7), [`33a206d`](https://github.com/mastra-ai/mastra/commit/33a206d7d0a52d17ebab8db5224c5091c086c86d), [`38643be`](https://github.com/mastra-ai/mastra/commit/38643beb41ab0d1f67b8754f057781022448a618), [`7c34315`](https://github.com/mastra-ai/mastra/commit/7c343153b26755a4cdcdd7897d2b4bd2758c29d4)]:
  - @mastra/core@1.76.0
  - @mastra/mcp@2.3.0

## 1.0.1-alpha.1

### Patch Changes

- Updated dependencies [[`b196f30`](https://github.com/mastra-ai/mastra/commit/b196f30602005325e95bde29a9b7676aeea14c42), [`cca0f8a`](https://github.com/mastra-ai/mastra/commit/cca0f8a543eca15c24be21c8ee43dc46fb7aefae), [`06e428d`](https://github.com/mastra-ai/mastra/commit/06e428d80ccbc54bb74eb6bd6f01a7fd4eddc45f), [`b875985`](https://github.com/mastra-ai/mastra/commit/b87598584f0f2b008242ed1f458b7f72ba6d42d1), [`85cfc88`](https://github.com/mastra-ai/mastra/commit/85cfc88fc5f196ef97cd2334441cd30cac99bce1), [`f2073f6`](https://github.com/mastra-ai/mastra/commit/f2073f6f2fff59ffca7eeac67579093454a0e761), [`a1c0020`](https://github.com/mastra-ai/mastra/commit/a1c002066736e54a4b07c03968b0df19cf1afb03), [`5068168`](https://github.com/mastra-ai/mastra/commit/50681683948fd55928d029a63f0de7e56976e1f4), [`6c9ad80`](https://github.com/mastra-ai/mastra/commit/6c9ad808c8503e812a72a48827ce425b9e78970f), [`a3269cd`](https://github.com/mastra-ai/mastra/commit/a3269cd4b92683780591ca782be491834787b861), [`152679c`](https://github.com/mastra-ai/mastra/commit/152679c4b74de8be29e5d932f6c4b35e79397516), [`7cb014d`](https://github.com/mastra-ai/mastra/commit/7cb014d3bdd96739c4bd7ad968af34c6a88ced7e), [`9f4ab32`](https://github.com/mastra-ai/mastra/commit/9f4ab3242bd686ff43c871fedeede1ed21260dbf), [`a831a8b`](https://github.com/mastra-ai/mastra/commit/a831a8be6b92cf7a549e7b9d851f3c4295d4431b)]:
  - @mastra/core@1.76.0-alpha.6
  - @mastra/mcp@2.3.0-alpha.1

## 1.0.1-alpha.0

### Patch Changes

- Added search tools so agents can find records directly instead of paging through full listings: `slack_search_channels` (find channels by name), `github_search_issues`, `github_search_repositories`, `github_search_code`, `hubspot_search_contacts`, `discord_search_members`, and `stripe_search_customers`. ([#26271](https://github.com/mastra-ai/mastra/pull/26271))

  ```ts
  const tools = await mastra.tools();
  // Find a channel without paging conversations.list manually
  await tools.slack_search_channels.execute({ query: 'eng-platform' }, { requestContext });
  // Search issues and PRs with GitHub's query syntax
  await tools.github_search_issues.execute({ q: 'repo:mastra-ai/mastra is:open label:bug' }, { requestContext });
  ```

- Updated dependencies [[`4b8f1d7`](https://github.com/mastra-ai/mastra/commit/4b8f1d74adb2b1742fd10ebb1d24e863329075aa), [`d4e6c7f`](https://github.com/mastra-ai/mastra/commit/d4e6c7fffdef836fc44276509596e78d7d785729), [`b801545`](https://github.com/mastra-ai/mastra/commit/b80154540bf557de296bcb6f068b5117b5d84ef9), [`ddb53f2`](https://github.com/mastra-ai/mastra/commit/ddb53f26142ccf6177dec5392b6dc867ce177d15), [`42a3c74`](https://github.com/mastra-ai/mastra/commit/42a3c748085fee95d4e38e42a4ccbce891ce3e3f), [`b801545`](https://github.com/mastra-ai/mastra/commit/b80154540bf557de296bcb6f068b5117b5d84ef9), [`a9c8af5`](https://github.com/mastra-ai/mastra/commit/a9c8af5b6b2449e4127ab30b662e79ac025cc4f0), [`028dc61`](https://github.com/mastra-ai/mastra/commit/028dc61f4802fad472603df1538c4ca126f8680f), [`2ef4283`](https://github.com/mastra-ai/mastra/commit/2ef428340d1eda6c6c8cfba4b90a43b88739f098), [`d45b854`](https://github.com/mastra-ai/mastra/commit/d45b854640e9b3d7fe7434061be988359ac2f470), [`b801545`](https://github.com/mastra-ai/mastra/commit/b80154540bf557de296bcb6f068b5117b5d84ef9), [`92004fd`](https://github.com/mastra-ai/mastra/commit/92004fd001edd2a0647f2531e0daf76a5825fc00), [`b389368`](https://github.com/mastra-ai/mastra/commit/b389368b0574a6a575a5835a11fc41437b78b842), [`835e2cd`](https://github.com/mastra-ai/mastra/commit/835e2cdba8dbef6848f18bb73bbb8aa9dad6dddf), [`0fca057`](https://github.com/mastra-ai/mastra/commit/0fca05756ac8409494d54c70106db2ef7dfc81fc), [`9db8229`](https://github.com/mastra-ai/mastra/commit/9db8229bc7c30133fb1c085f710f1fbf94e5d335), [`3a7e3d0`](https://github.com/mastra-ai/mastra/commit/3a7e3d01211a7ad5696b242f033cd1a30b06912e), [`005161a`](https://github.com/mastra-ai/mastra/commit/005161a90ac9a8d25a4f9b1edc95c139e5d295d9), [`c7283d7`](https://github.com/mastra-ai/mastra/commit/c7283d715d9c8a7f3d3afd904f402ea0d4d843c4), [`2f14b26`](https://github.com/mastra-ai/mastra/commit/2f14b267b06da7255ef7c131f1138993c39bd733), [`ea7ca75`](https://github.com/mastra-ai/mastra/commit/ea7ca755a470f026606949567da32e69969ef16c)]:
  - @mastra/core@1.76.0-alpha.1
  - @mastra/mcp@2.2.1-alpha.0

## 1.0.0

### Major Changes

- **Breaking:** Discovered MCP tools no longer require approval by default, matching `@mastra/mcp`'s own default. Opt into approval per integration with the new `requireApproval` option. ([#25740](https://github.com/mastra-ai/mastra/pull/25740))

  Previously, every MCP tool discovered through `connect()` was forced to require approval, with an `autoApproveTools` escape hatch to list specific keys that should skip it. The forced-approval policy made the typical case needlessly interactive and diverged from `@mastra/mcp`, whose default is "no approval unless the server definition opts in."

  The new `requireApproval` option replaces `autoApproveTools` and applies to generated HTTP toolsets as well as discovered MCP tools:

  - Omit (or pass `false`) → no approval required for any tool on this provider
  - `true` → every tool on this provider requires approval
  - `string[]` → approval required only for the listed tool keys

  Unknown names in the array fail resolution with an `invalid_options` error instead of silently dropping the provider, so a typo can neither widen access nor remove the toolset. A config that still contains the removed `autoApproveTools` key throws at `tools()` call time with a migration hint, so loosely typed configs cannot carry the dead option forward and run previously-gated tools without a prompt.

  If you relied on the old always-on default (for example, agents scaffolded from the connect templates), opt back in explicitly with `requireApproval: true` on the providers whose tools should prompt before running.

  **Migration**

  ```ts
  // Before: approval required by default, allowlist of tools that skip it
  connect({
    integrations: {
      neon: { autoApproveTools: ['neon_list_projects', 'neon_describe_project'] },
    },
  });

  // After (conservative): gate every tool on the provider. This preserves the
  // former approval policy, except the tools previously listed in
  // autoApproveTools now prompt too.
  connect({ integrations: { neon: { requireApproval: true } } });

  // After (targeted): gate only the listed tools. Not equivalent to the old
  // default; every tool missing from the list runs without a prompt, so list
  // every tool that must stay gated.
  connect({
    integrations: {
      neon: { requireApproval: ['neon_delete_project'] },
    },
  });
  ```

### Minor Changes

- Reworked the `@mastra/connect` API ahead of the first stable release. Breaking: the package has not shipped stable, so no deprecation period applies. ([#26084](https://github.com/mastra-ai/mastra/pull/26084))

  **Renamed `integrations` to `providers`**

  The option on `tools()` and `channels()` is now called `providers`, with types renamed to match (`ToolsProviderOptions`, `ChannelsProviders`, `ChannelsProviderOptions`).

  ```ts
  // Before
  const connectTools = tools({ integrations: { linear: { allowTools: ['linear_get_issue'] } } });

  // After
  const connectTools = tools({ providers: { linear: { allowTools: ['linear_get_issue'] } } });
  ```

  **Merge your own tools in a dynamic `tools` callback**

  Spread the resolver's result alongside local tools; your tools win on key collision.

  ```ts
  const agent = new Agent({
    // ...
    tools: async ctx => ({ ...(await connectTools(ctx)), weatherTool }),
  });
  ```

  A `.with()` convenience method also exists for the same merge (`tools: connectTools.with({ weatherTool })`); it accepts a static record or a (sync/async, optionally context-reading) function, and calls chain.

  **Simpler provider selection**

  The array form is now a real allowlist (only the listed providers resolve), and the record form accepts boolean shorthand:

  ```ts
  tools({ providers: ['linear', 'resend'] }); // only these resolve
  tools({ providers: { linear: true, github: false } }); // enable / exclude
  ```

  Unknown provider ids now fail with `invalid_options` instead of silently resolving nothing. `channels()` throws at call time; `tools()` checks ids against the platform catalog when it resolves tools, and if the catalog can't be reached it logs a warning and skips the id.

  In `channels()`, `slack` is accepted as an alias for the platform's `slack-channels` key, so the common spelling needs no quotes:

  ```ts
  channels({ providers: { slack: true, discord: true } });
  ```

  Both spellings configure the same channel; naming it twice throws.

  **Glob filters and top-level defaults**

  `allowTools`, `disallowTools`, and `requireApproval` accept `*` globs, and all three can be set at the top level of `tools()` as defaults for every provider. Per-provider options win, including `requireApproval: false` to opt out of a global policy.

  ```ts
  tools({
    requireApproval: ['*_delete_*', '*_send_*'],
    providers: { linear: { requireApproval: false } },
  });
  ```

  A per-provider glob that matches nothing fails like an unknown literal name, so typos never silently widen access.

  **Removed**

  - The deprecated `connect()` alias of `tools()`.
  - The `environment()` sandbox credential surface.
  - The `MASTRA_<PROVIDER>_CONNECTION_ID` env-var pin is no longer documented (it keeps working); pass `connectionId` per provider instead.
  - The `TOOLS` registry alias (use `PROVIDERS`) and the `findRegistration`/`findChannelRegistration` lookup helpers.
  - Internal toolset plumbing (`defineProxyTool`, `applyAllowTools`, `resolveConnectionId` and their types) is no longer exported.
  - The `disabled: true` per-provider field — use the `false` shorthand instead: `providers: { github: false }`.
  - The resolver `invalidate()` method — call `refresh()` to force a fetch now, or lower `ttlMs` to control freshness.

- Discord (channel **and** generated tools) now targets the platform's `discord` integration as a **single API-key connection** whose credential is the bot token, sourced from the encrypted `/credentials` endpoint on every call. The same connection powers both the channel and every generated tool from one credential. ([#25358](https://github.com/mastra-ai/mastra/pull/25358))

  **Why:** connection metadata is treated as non-secret by the platform, so a bot token stored there was readable by any caller with project access. Every Discord surface now reads the bot token from the platform's encrypted, audited credentials path.

  **Breaking:**

  - The 33 generated Discord tools no longer read the bot token from connection metadata; they call `getConnectionWithCredentials()` and use `credentials.apiKey`.
  - The `discord` integration on the platform is now API-key auth (Nango's `discord-bot` provider), not OAuth. OAuth-typed credentials on the channel are skipped with a warning — Discord rejects OAuth user tokens for bot authentication.

  **Migration:**

  1. Reconnect the `discord` integration on the platform against the new API-key auth flow (Nango's `discord-bot`) and paste the bot token when prompted. The token is now stored in the encrypted credential, not connection metadata.
  2. Remove any `botToken` you were still writing to connection metadata — it is no longer read and, since metadata is non-secret, it should not be left behind.

  Before:

  ```ts
  // Bot token was pulled from non-secret connection metadata.
  // Tools called `getMetadata<{ botToken: string }>()` internally.
  ```

  After:

  ```ts
  import { channels, tools } from '@mastra/connect';

  const projectId = 'proj_...';

  // Generated Discord tools — bot token now comes from the encrypted
  // `credentials.apiKey` on the `discord` connection.
  const toolResolver = tools({
    projectId,
    integrations: { discord: { connectionId: 'conn_...' } },
  });
  const discordTools = await toolResolver();

  // Discord channel — same `discord` connection, same credential.
  const channelResolver = await channels({
    projectId,
    integrations: {
      discord: { providerOptions: { commandScope: 'global' } },
    },
  });
  const providers = await channelResolver(); // providers.discord
  ```

- Improved error handling across all providers and updated the Clerk tools, verified by a new live end-to-end test suite that exercises every tool of all 26 checked-in providers. ([#25815](https://github.com/mastra-ai/mastra/pull/25815))

  **Clearer error messages** — errors returned as `{ errors: [{ message, long_message }] }` (Clerk, Linear, and other providers) now surface the human-readable message instead of a generic failure.

  **Fixed error recovery in generated tools** — `MastraConnectError` now also exposes its HTTP status as `error.response.status`. Generated tools check this field in their error handlers (for example the create-vs-update fallback in `github_create_or_update_file`), which previously never matched and failed instead of recovering.

  **Updated Clerk tools** (regenerated from the upstream template fix, NangoHQ/integration-templates#670):

  - `clerk_list_sessions` now requires `client_id` or `user_id` and no longer returns `total`.
  - `clerk_create_user` now requires at least one identifier (`email_address`, `phone_number`, or `username`).
  - `clerk_list_users` now returns an accurate `total`.

  ```ts
  // Before: accepted by the schema, then rejected by the Clerk API
  await toolset.clerk_list_sessions.execute({ status: 'active' });

  // After: the input schema requires a client or user filter
  await toolset.clerk_list_sessions.execute({ user_id: 'user_123', status: 'active' });
  ```

- Added Microsoft Teams to `channels()` and re-keyed the Slack channel from `slack` to `slack-channels`. ([#25332](https://github.com/mastra-ai/mastra/pull/25332))

  **Microsoft Teams**: projects with an active `microsoft-teams` platform connection now resolve a `TeamsProvider` automatically — no bot credentials in your code. Connecting an agent provisions a dedicated Teams bot for it through the platform connection. Requires `MASTRA_ENCRYPTION_KEY` (a 32-byte value, base64-encoded) in the server environment: the Teams install store persists each provisioned bot's client secret at rest, so `channels()` refuses to construct the Teams provider without it and skips the integration with a warning until a key is configured.

  **Breaking: Slack channel integration id renamed**. Use the `slack-channels` connection to hook the Slack channel up to agents; the existing `slack` connection continues to back the generated Slack **tools**. Two separate connections, one purpose each.

  If you pass per-integration overrides to `channels()`, migrate the key:

  ```diff
   channels: await channels({
     projectId: process.env.MASTRA_PROJECT_ID,
     integrations: {
  -    slack: { providerOptions: { defaultChannel: 'C123' } },
  +    'slack-channels': { providerOptions: { defaultChannel: 'C123' } },
     },
   }),
  ```

  ```typescript
  import { Mastra } from '@mastra/core/mastra';
  import { channels } from '@mastra/connect';

  const mastra = new Mastra({
    agents: { myAgent },
    channels: await channels({ projectId: process.env.MASTRA_PROJECT_ID }),
  });

  // With `microsoft-teams` and `slack-channels` connections active, both
  // channels resolve automatically and agents can be connected from Studio
  // or via the API. Teams additionally requires MASTRA_ENCRYPTION_KEY set
  // in the server environment.
  ```

- Connect tool calls now show up in traces. When observability is enabled, every platform API call and proxied vendor call appears as a child span under the tool call span, recording the method, a safe route template, connection id, and response status. Spans never include query strings, headers, bodies, or vendor path segments; apps without observability configured are unaffected. ([#26080](https://github.com/mastra-ai/mastra/pull/26080))

- Add Google Analytics (GA4) provider to `@mastra/connect` with 11 generated tools from the Nango integration-templates upstream: `archive-conversion-event`, `batch-run-reports`, `create-conversion-event`, `create-data-stream`, `create-property`, `get-metadata`, `run-pivot-report`, `run-realtime-report`, `run-report`, `update-data-stream`, and `update-property`. ([#25743](https://github.com/mastra-ai/mastra/pull/25743))

  Opt in by setting `MASTRA_GOOGLE_ANALYTICS_CONNECTION_ID` and selecting `google-analytics` in the `integrations` map.

### Patch Changes

- Fixed Jira issue creation so agents can discover project-specific issue types and their required fields. ([#26119](https://github.com/mastra-ai/mastra/pull/26119))

- `@mastra/connect` now requires `@mastra/core` 1.75.0 or later, matching the `@mastra/mcp` version it depends on. ([#25985](https://github.com/mastra-ai/mastra/pull/25985))

- Updated dependencies [[`b54fda3`](https://github.com/mastra-ai/mastra/commit/b54fda3f30330d65e52bf34802f0aa4035e30ef8), [`b0d2c38`](https://github.com/mastra-ai/mastra/commit/b0d2c387ec339229d878fdd9bbf6b6f87ec308b8), [`97644a7`](https://github.com/mastra-ai/mastra/commit/97644a78cafe8276026509c56a70108075e950b7), [`06e3dcf`](https://github.com/mastra-ai/mastra/commit/06e3dcf59aa937d8d5ab4de61b87465dfe38a62d), [`56eb894`](https://github.com/mastra-ai/mastra/commit/56eb894700575480c0e5d14a1ed7b633008610f2), [`79b3c78`](https://github.com/mastra-ai/mastra/commit/79b3c7875c511a718526020e3442bca433787199), [`6babc6d`](https://github.com/mastra-ai/mastra/commit/6babc6d526fc79c6633c796182de47a7a88d8bc1), [`8a5278a`](https://github.com/mastra-ai/mastra/commit/8a5278a8ab3fc6d4ae81073c7cef100954b4f0ef), [`d253891`](https://github.com/mastra-ai/mastra/commit/d2538914d2305d905bc9ed1dc7928b7f7ecc931a), [`7a50f76`](https://github.com/mastra-ai/mastra/commit/7a50f76900eb1488f755090651deae87b57cbab1), [`6cb981b`](https://github.com/mastra-ai/mastra/commit/6cb981bc62994e4c775864204617af70a7db3c4a), [`4cf860a`](https://github.com/mastra-ai/mastra/commit/4cf860a5a550a21fabce43010e6f1c95710e155c), [`e554c6d`](https://github.com/mastra-ai/mastra/commit/e554c6d7ff40805950f37a230ede4e2db82fc426), [`e5f53fe`](https://github.com/mastra-ai/mastra/commit/e5f53fe5965b22b274435bde05fd75f0b851e1e5), [`9c5fd7d`](https://github.com/mastra-ai/mastra/commit/9c5fd7dd5468d4b029d1015a711b328010a71484), [`af5086d`](https://github.com/mastra-ai/mastra/commit/af5086da68bd70cd263d9234684e7fa5c90fc61d), [`8a5278a`](https://github.com/mastra-ai/mastra/commit/8a5278a8ab3fc6d4ae81073c7cef100954b4f0ef), [`dac82ea`](https://github.com/mastra-ai/mastra/commit/dac82eaa324b66acad38d468799fa4e66594107f), [`3b03b05`](https://github.com/mastra-ai/mastra/commit/3b03b054281496e07201284f686b20b4dc2c51b1), [`06496a9`](https://github.com/mastra-ai/mastra/commit/06496a961baaa86178efe24be052107ea019d649), [`616ef0f`](https://github.com/mastra-ai/mastra/commit/616ef0fa482a7724f5e93609ab4f3960e3784a17), [`bcc2ceb`](https://github.com/mastra-ai/mastra/commit/bcc2ceb951d5259d09cde558dd6b86015b096d5c), [`9d4f647`](https://github.com/mastra-ai/mastra/commit/9d4f647c52ac5701f04ff320399d01b4cc2f0942), [`cdf0d0b`](https://github.com/mastra-ai/mastra/commit/cdf0d0bcad55398a2022bbf10fe921ca801d09ac), [`7736c40`](https://github.com/mastra-ai/mastra/commit/7736c40dedd54ce840f834f7de862e64895cd3a8), [`ce51958`](https://github.com/mastra-ai/mastra/commit/ce5195800c77c90141ee38684b4b163006dd56ff), [`b9c0fe5`](https://github.com/mastra-ai/mastra/commit/b9c0fe5e4cc4bc1758a7569837ae9e76a6e35839), [`bf982e9`](https://github.com/mastra-ai/mastra/commit/bf982e91512d5fb864984b44e649f104b7a9d7a4), [`da4eac9`](https://github.com/mastra-ai/mastra/commit/da4eac96c1856b81dd132183bccb3247de1d427f), [`832f57d`](https://github.com/mastra-ai/mastra/commit/832f57da36a03e5a90bf3ccc90e9df26ecf7d59d), [`97644a7`](https://github.com/mastra-ai/mastra/commit/97644a78cafe8276026509c56a70108075e950b7), [`ed8b01a`](https://github.com/mastra-ai/mastra/commit/ed8b01a81ebf018779571de5d9af63cdc61c5693), [`a3d23f9`](https://github.com/mastra-ai/mastra/commit/a3d23f9c2ea1283001b06dffd5015f798bf75d9d), [`757b1e4`](https://github.com/mastra-ai/mastra/commit/757b1e48e8645fd99551b0af9e8ce1b415f876ea), [`edf1ce6`](https://github.com/mastra-ai/mastra/commit/edf1ce69cc703f917cd2ee06488293a1f1d45597), [`824eb7f`](https://github.com/mastra-ai/mastra/commit/824eb7fef2eb3a52a63c59c2b879c7211294e5ae), [`648a4f3`](https://github.com/mastra-ai/mastra/commit/648a4f3ec442416816173e5fd64b97efd930df8d), [`539b958`](https://github.com/mastra-ai/mastra/commit/539b958da37c302f0b8bee5d9ce2b063c63ab09a), [`847a426`](https://github.com/mastra-ai/mastra/commit/847a426fc2158fdec7c939e576e8072c7998f2e3), [`01ac36b`](https://github.com/mastra-ai/mastra/commit/01ac36bf59295cf16d7a86c04f5776a4f1c98132), [`4c1bc9d`](https://github.com/mastra-ai/mastra/commit/4c1bc9d87fb5545b190e7e691331576781bffecf), [`f6fb6bc`](https://github.com/mastra-ai/mastra/commit/f6fb6bc2b0efadd6b744b6f73f07aa9800e5fc07), [`810b48d`](https://github.com/mastra-ai/mastra/commit/810b48dd77d992966a47ca5920e3c32267521b3a), [`7e63f04`](https://github.com/mastra-ai/mastra/commit/7e63f0486ea13841fc64395e3c03866afa476449), [`b0d2b33`](https://github.com/mastra-ai/mastra/commit/b0d2b336efd2a023a9f29218b442b386e42248f9), [`7a5c69e`](https://github.com/mastra-ai/mastra/commit/7a5c69e59d6f23b68c44887b15a674715e8c876f), [`53ef78f`](https://github.com/mastra-ai/mastra/commit/53ef78fa1314549de9e3ac8fd7bf57941112e316), [`9131d74`](https://github.com/mastra-ai/mastra/commit/9131d7459cfbd67037b7ea2515fcf22b60c213f3), [`196fd89`](https://github.com/mastra-ai/mastra/commit/196fd89df87b1675adcff0d4eeb1cd75965e40cb), [`b1a5896`](https://github.com/mastra-ai/mastra/commit/b1a5896196764500614cd435c48c6364a00e8726), [`0a37598`](https://github.com/mastra-ai/mastra/commit/0a375986869049865023d765337db427b6e27436), [`3acf1e3`](https://github.com/mastra-ai/mastra/commit/3acf1e36e26835caac9c22764bc87ee536ef5a62), [`7a046c6`](https://github.com/mastra-ai/mastra/commit/7a046c6a75c27d9859d695a59f6b3e8a96f6bfc8), [`9168424`](https://github.com/mastra-ai/mastra/commit/9168424453b5c0d793e0ddaa8066dceec60f619a), [`e1478fc`](https://github.com/mastra-ai/mastra/commit/e1478fc0cb9284f2e6fca7e582381c06749e2c06), [`6efbfad`](https://github.com/mastra-ai/mastra/commit/6efbfad1d763f54a2b346579d43a67ad0d92ce42), [`6cb981b`](https://github.com/mastra-ai/mastra/commit/6cb981bc62994e4c775864204617af70a7db3c4a), [`fb03761`](https://github.com/mastra-ai/mastra/commit/fb0376186c5fc8fc633c38d13a8dcc7c976318d8), [`1d94199`](https://github.com/mastra-ai/mastra/commit/1d94199fbb65d5acbcd0101bcbac96876e35cac4), [`018ae9d`](https://github.com/mastra-ai/mastra/commit/018ae9d2f4ebfd3bd6f267d0010171a546cb3abf), [`3e7a81b`](https://github.com/mastra-ai/mastra/commit/3e7a81b4e9b2c9de440b85b315a8297418afbaca), [`5054905`](https://github.com/mastra-ai/mastra/commit/5054905e5856fb8fe41c8d1b54859ad6e9169074), [`8fd2313`](https://github.com/mastra-ai/mastra/commit/8fd23138d68dd1b1b324a45db645c4968df45751), [`c3caa9a`](https://github.com/mastra-ai/mastra/commit/c3caa9a04cfa7652a9e5e214839285074eaa3f05), [`077dc71`](https://github.com/mastra-ai/mastra/commit/077dc7181a69bd473319ce1c48f7fd2fcdf95b97), [`8a5278a`](https://github.com/mastra-ai/mastra/commit/8a5278a8ab3fc6d4ae81073c7cef100954b4f0ef), [`718207d`](https://github.com/mastra-ai/mastra/commit/718207d5cc37d625bea6ff290fe25a949d3594f6), [`c498e24`](https://github.com/mastra-ai/mastra/commit/c498e249038d08a2e2fc31eed7ba4ca5e7fa1aa8), [`873b67e`](https://github.com/mastra-ai/mastra/commit/873b67e1e80e33cedf1809bf51f342cf7e9e654f), [`c96dab0`](https://github.com/mastra-ai/mastra/commit/c96dab05e69601667bc237ff2b27b9cb7d1f50c6), [`6a4f0bd`](https://github.com/mastra-ai/mastra/commit/6a4f0bd01016fba8d8dea5159a18c6a400237256), [`a4b2030`](https://github.com/mastra-ai/mastra/commit/a4b2030f6a1cb7123530f99d06f2b9e461e63932), [`2a48242`](https://github.com/mastra-ai/mastra/commit/2a48242a18f7444896bf8c7054fb59c0afae050e), [`07440af`](https://github.com/mastra-ai/mastra/commit/07440affa587b68f8348eb68e92fc1aa1817b61f), [`499f480`](https://github.com/mastra-ai/mastra/commit/499f480c86ba137356367e6b6281ba02b42d8169), [`bb57489`](https://github.com/mastra-ai/mastra/commit/bb5748958b6d404619884f7e04a0d7619fdebae7), [`045d583`](https://github.com/mastra-ai/mastra/commit/045d583852e55d0c1c518d2f5f9c33b48243cf7d), [`4ec3ccd`](https://github.com/mastra-ai/mastra/commit/4ec3ccde9924c27e7320f7bbe26c932731b7b4cd), [`3439cb2`](https://github.com/mastra-ai/mastra/commit/3439cb236f17bd248a326ff7f2c934cfb9974936), [`b8be029`](https://github.com/mastra-ai/mastra/commit/b8be0295bf88782f95702e65349a714d03a787d1)]:
  - @mastra/core@1.75.0
  - @mastra/mcp@2.2.0
  - @mastra/slack@1.7.2
  - @mastra/telegram@0.2.2
  - @mastra/teams@0.1.1
  - @mastra/discord@1.3.0

## 1.0.0-alpha.4

### Minor Changes

- Reworked the `@mastra/connect` API ahead of the first stable release. Breaking: the package has not shipped stable, so no deprecation period applies. ([#26084](https://github.com/mastra-ai/mastra/pull/26084))

  **Renamed `integrations` to `providers`**

  The option on `tools()` and `channels()` is now called `providers`, with types renamed to match (`ToolsProviderOptions`, `ChannelsProviders`, `ChannelsProviderOptions`).

  ```ts
  // Before
  const connectTools = tools({ integrations: { linear: { allowTools: ['linear_get_issue'] } } });

  // After
  const connectTools = tools({ providers: { linear: { allowTools: ['linear_get_issue'] } } });
  ```

  **Merge your own tools in a dynamic `tools` callback**

  Spread the resolver's result alongside local tools; your tools win on key collision.

  ```ts
  const agent = new Agent({
    // ...
    tools: async ctx => ({ ...(await connectTools(ctx)), weatherTool }),
  });
  ```

  A `.with()` convenience method also exists for the same merge (`tools: connectTools.with({ weatherTool })`); it accepts a static record or a (sync/async, optionally context-reading) function, and calls chain.

  **Simpler provider selection**

  The array form is now a real allowlist (only the listed providers resolve), and the record form accepts boolean shorthand:

  ```ts
  tools({ providers: ['linear', 'resend'] }); // only these resolve
  tools({ providers: { linear: true, github: false } }); // enable / exclude
  ```

  Unknown provider ids now fail with `invalid_options` instead of silently resolving nothing. `channels()` throws at call time; `tools()` checks ids against the platform catalog when it resolves tools, and if the catalog can't be reached it logs a warning and skips the id.

  In `channels()`, `slack` is accepted as an alias for the platform's `slack-channels` key, so the common spelling needs no quotes:

  ```ts
  channels({ providers: { slack: true, discord: true } });
  ```

  Both spellings configure the same channel; naming it twice throws.

  **Glob filters and top-level defaults**

  `allowTools`, `disallowTools`, and `requireApproval` accept `*` globs, and all three can be set at the top level of `tools()` as defaults for every provider. Per-provider options win, including `requireApproval: false` to opt out of a global policy.

  ```ts
  tools({
    requireApproval: ['*_delete_*', '*_send_*'],
    providers: { linear: { requireApproval: false } },
  });
  ```

  A per-provider glob that matches nothing fails like an unknown literal name, so typos never silently widen access.

  **Removed**

  - The deprecated `connect()` alias of `tools()`.
  - The `environment()` sandbox credential surface.
  - The `MASTRA_<PROVIDER>_CONNECTION_ID` env-var pin is no longer documented (it keeps working); pass `connectionId` per provider instead.
  - The `TOOLS` registry alias (use `PROVIDERS`) and the `findRegistration`/`findChannelRegistration` lookup helpers.
  - Internal toolset plumbing (`defineProxyTool`, `applyAllowTools`, `resolveConnectionId` and their types) is no longer exported.
  - The `disabled: true` per-provider field — use the `false` shorthand instead: `providers: { github: false }`.
  - The resolver `invalidate()` method — call `refresh()` to force a fetch now, or lower `ttlMs` to control freshness.

### Patch Changes

- Fixed Jira issue creation so agents can discover project-specific issue types and their required fields. ([#26119](https://github.com/mastra-ai/mastra/pull/26119))

- Updated dependencies [[`6babc6d`](https://github.com/mastra-ai/mastra/commit/6babc6d526fc79c6633c796182de47a7a88d8bc1), [`e554c6d`](https://github.com/mastra-ai/mastra/commit/e554c6d7ff40805950f37a230ede4e2db82fc426), [`7736c40`](https://github.com/mastra-ai/mastra/commit/7736c40dedd54ce840f834f7de862e64895cd3a8), [`bf982e9`](https://github.com/mastra-ai/mastra/commit/bf982e91512d5fb864984b44e649f104b7a9d7a4), [`da4eac9`](https://github.com/mastra-ai/mastra/commit/da4eac96c1856b81dd132183bccb3247de1d427f), [`539b958`](https://github.com/mastra-ai/mastra/commit/539b958da37c302f0b8bee5d9ce2b063c63ab09a), [`810b48d`](https://github.com/mastra-ai/mastra/commit/810b48dd77d992966a47ca5920e3c32267521b3a), [`7a5c69e`](https://github.com/mastra-ai/mastra/commit/7a5c69e59d6f23b68c44887b15a674715e8c876f), [`fb03761`](https://github.com/mastra-ai/mastra/commit/fb0376186c5fc8fc633c38d13a8dcc7c976318d8), [`6a4f0bd`](https://github.com/mastra-ai/mastra/commit/6a4f0bd01016fba8d8dea5159a18c6a400237256), [`07440af`](https://github.com/mastra-ai/mastra/commit/07440affa587b68f8348eb68e92fc1aa1817b61f), [`3439cb2`](https://github.com/mastra-ai/mastra/commit/3439cb236f17bd248a326ff7f2c934cfb9974936)]:
  - @mastra/slack@1.7.2-alpha.1
  - @mastra/telegram@0.2.2-alpha.1
  - @mastra/teams@0.1.1-alpha.0
  - @mastra/core@1.75.0-alpha.8

## 1.0.0-alpha.3

### Minor Changes

- Connect tool calls now show up in traces. When observability is enabled, every platform API call and proxied vendor call appears as a child span under the tool call span, recording the method, a safe route template, connection id, and response status. Spans never include query strings, headers, bodies, or vendor path segments; apps without observability configured are unaffected. ([#26080](https://github.com/mastra-ai/mastra/pull/26080))

### Patch Changes

- Updated dependencies [[`97644a7`](https://github.com/mastra-ai/mastra/commit/97644a78cafe8276026509c56a70108075e950b7), [`d253891`](https://github.com/mastra-ai/mastra/commit/d2538914d2305d905bc9ed1dc7928b7f7ecc931a), [`4cf860a`](https://github.com/mastra-ai/mastra/commit/4cf860a5a550a21fabce43010e6f1c95710e155c), [`af5086d`](https://github.com/mastra-ai/mastra/commit/af5086da68bd70cd263d9234684e7fa5c90fc61d), [`dac82ea`](https://github.com/mastra-ai/mastra/commit/dac82eaa324b66acad38d468799fa4e66594107f), [`97644a7`](https://github.com/mastra-ai/mastra/commit/97644a78cafe8276026509c56a70108075e950b7), [`0a37598`](https://github.com/mastra-ai/mastra/commit/0a375986869049865023d765337db427b6e27436), [`018ae9d`](https://github.com/mastra-ai/mastra/commit/018ae9d2f4ebfd3bd6f267d0010171a546cb3abf), [`c498e24`](https://github.com/mastra-ai/mastra/commit/c498e249038d08a2e2fc31eed7ba4ca5e7fa1aa8), [`045d583`](https://github.com/mastra-ai/mastra/commit/045d583852e55d0c1c518d2f5f9c33b48243cf7d)]:
  - @mastra/core@1.75.0-alpha.7
  - @mastra/mcp@2.2.0-alpha.2
  - @mastra/discord@1.3.0-alpha.1

## 1.0.0-alpha.2

### Major Changes

- **Breaking:** Discovered MCP tools no longer require approval by default, matching `@mastra/mcp`'s own default. Opt into approval per integration with the new `requireApproval` option. ([#25740](https://github.com/mastra-ai/mastra/pull/25740))

  Previously, every MCP tool discovered through `connect()` was forced to require approval, with an `autoApproveTools` escape hatch to list specific keys that should skip it. The forced-approval policy made the typical case needlessly interactive and diverged from `@mastra/mcp`, whose default is "no approval unless the server definition opts in."

  The new `requireApproval` option replaces `autoApproveTools` and applies to generated HTTP toolsets as well as discovered MCP tools:

  - Omit (or pass `false`) → no approval required for any tool on this provider
  - `true` → every tool on this provider requires approval
  - `string[]` → approval required only for the listed tool keys

  Unknown names in the array fail resolution with an `invalid_options` error instead of silently dropping the provider, so a typo can neither widen access nor remove the toolset. A config that still contains the removed `autoApproveTools` key throws at `tools()` call time with a migration hint, so loosely typed configs cannot carry the dead option forward and run previously-gated tools without a prompt.

  If you relied on the old always-on default (for example, agents scaffolded from the connect templates), opt back in explicitly with `requireApproval: true` on the providers whose tools should prompt before running.

  **Migration**

  ```ts
  // Before: approval required by default, allowlist of tools that skip it
  connect({
    integrations: {
      neon: { autoApproveTools: ['neon_list_projects', 'neon_describe_project'] },
    },
  });

  // After (conservative): gate every tool on the provider. This preserves the
  // former approval policy, except the tools previously listed in
  // autoApproveTools now prompt too.
  connect({ integrations: { neon: { requireApproval: true } } });

  // After (targeted): gate only the listed tools. Not equivalent to the old
  // default; every tool missing from the list runs without a prompt, so list
  // every tool that must stay gated.
  connect({
    integrations: {
      neon: { requireApproval: ['neon_delete_project'] },
    },
  });
  ```

### Minor Changes

- Improved error handling across all providers and updated the Clerk tools, verified by a new live end-to-end test suite that exercises every tool of all 26 checked-in providers. ([#25815](https://github.com/mastra-ai/mastra/pull/25815))

  **Clearer error messages** — errors returned as `{ errors: [{ message, long_message }] }` (Clerk, Linear, and other providers) now surface the human-readable message instead of a generic failure.

  **Fixed error recovery in generated tools** — `MastraConnectError` now also exposes its HTTP status as `error.response.status`. Generated tools check this field in their error handlers (for example the create-vs-update fallback in `github_create_or_update_file`), which previously never matched and failed instead of recovering.

  **Updated Clerk tools** (regenerated from the upstream template fix, NangoHQ/integration-templates#670):

  - `clerk_list_sessions` now requires `client_id` or `user_id` and no longer returns `total`.
  - `clerk_create_user` now requires at least one identifier (`email_address`, `phone_number`, or `username`).
  - `clerk_list_users` now returns an accurate `total`.

  ```ts
  // Before: accepted by the schema, then rejected by the Clerk API
  await toolset.clerk_list_sessions.execute({ status: 'active' });

  // After: the input schema requires a client or user filter
  await toolset.clerk_list_sessions.execute({ user_id: 'user_123', status: 'active' });
  ```

- Added Microsoft Teams to `channels()` and re-keyed the Slack channel from `slack` to `slack-channels`. ([#25332](https://github.com/mastra-ai/mastra/pull/25332))

  **Microsoft Teams**: projects with an active `microsoft-teams` platform connection now resolve a `TeamsProvider` automatically — no bot credentials in your code. Connecting an agent provisions a dedicated Teams bot for it through the platform connection. Requires `MASTRA_ENCRYPTION_KEY` (a 32-byte value, base64-encoded) in the server environment: the Teams install store persists each provisioned bot's client secret at rest, so `channels()` refuses to construct the Teams provider without it and skips the integration with a warning until a key is configured.

  **Breaking: Slack channel integration id renamed**. Use the `slack-channels` connection to hook the Slack channel up to agents; the existing `slack` connection continues to back the generated Slack **tools**. Two separate connections, one purpose each.

  If you pass per-integration overrides to `channels()`, migrate the key:

  ```diff
   channels: await channels({
     projectId: process.env.MASTRA_PROJECT_ID,
     integrations: {
  -    slack: { providerOptions: { defaultChannel: 'C123' } },
  +    'slack-channels': { providerOptions: { defaultChannel: 'C123' } },
     },
   }),
  ```

  ```typescript
  import { Mastra } from '@mastra/core/mastra';
  import { channels } from '@mastra/connect';

  const mastra = new Mastra({
    agents: { myAgent },
    channels: await channels({ projectId: process.env.MASTRA_PROJECT_ID }),
  });

  // With `microsoft-teams` and `slack-channels` connections active, both
  // channels resolve automatically and agents can be connected from Studio
  // or via the API. Teams additionally requires MASTRA_ENCRYPTION_KEY set
  // in the server environment.
  ```

### Patch Changes

- `@mastra/connect` now requires `@mastra/core` 1.75.0 or later, matching the `@mastra/mcp` version it depends on. ([#25985](https://github.com/mastra-ai/mastra/pull/25985))

- Updated dependencies [[`8a5278a`](https://github.com/mastra-ai/mastra/commit/8a5278a8ab3fc6d4ae81073c7cef100954b4f0ef), [`7a50f76`](https://github.com/mastra-ai/mastra/commit/7a50f76900eb1488f755090651deae87b57cbab1), [`6cb981b`](https://github.com/mastra-ai/mastra/commit/6cb981bc62994e4c775864204617af70a7db3c4a), [`8a5278a`](https://github.com/mastra-ai/mastra/commit/8a5278a8ab3fc6d4ae81073c7cef100954b4f0ef), [`616ef0f`](https://github.com/mastra-ai/mastra/commit/616ef0fa482a7724f5e93609ab4f3960e3784a17), [`9168424`](https://github.com/mastra-ai/mastra/commit/9168424453b5c0d793e0ddaa8066dceec60f619a), [`6cb981b`](https://github.com/mastra-ai/mastra/commit/6cb981bc62994e4c775864204617af70a7db3c4a), [`5054905`](https://github.com/mastra-ai/mastra/commit/5054905e5856fb8fe41c8d1b54859ad6e9169074), [`8a5278a`](https://github.com/mastra-ai/mastra/commit/8a5278a8ab3fc6d4ae81073c7cef100954b4f0ef), [`873b67e`](https://github.com/mastra-ai/mastra/commit/873b67e1e80e33cedf1809bf51f342cf7e9e654f), [`c96dab0`](https://github.com/mastra-ai/mastra/commit/c96dab05e69601667bc237ff2b27b9cb7d1f50c6)]:
  - @mastra/core@1.75.0-alpha.5
  - @mastra/discord@1.3.0-alpha.0
  - @mastra/mcp@2.2.0-alpha.1
  - @mastra/slack@1.7.2-alpha.0
  - @mastra/telegram@0.2.2-alpha.0

## 0.7.0-alpha.1

### Minor Changes

- Discord (channel **and** generated tools) now targets the platform's `discord` integration as a **single API-key connection** whose credential is the bot token, sourced from the encrypted `/credentials` endpoint on every call. The same connection powers both the channel and every generated tool from one credential. ([#25358](https://github.com/mastra-ai/mastra/pull/25358))

  **Why:** connection metadata is treated as non-secret by the platform, so a bot token stored there was readable by any caller with project access. Every Discord surface now reads the bot token from the platform's encrypted, audited credentials path.

  **Breaking:**

  - The 33 generated Discord tools no longer read the bot token from connection metadata; they call `getConnectionWithCredentials()` and use `credentials.apiKey`.
  - The `discord` integration on the platform is now API-key auth (Nango's `discord-bot` provider), not OAuth. OAuth-typed credentials on the channel are skipped with a warning — Discord rejects OAuth user tokens for bot authentication.

  **Migration:**

  1. Reconnect the `discord` integration on the platform against the new API-key auth flow (Nango's `discord-bot`) and paste the bot token when prompted. The token is now stored in the encrypted credential, not connection metadata.
  2. Remove any `botToken` you were still writing to connection metadata — it is no longer read and, since metadata is non-secret, it should not be left behind.

  Before:

  ```ts
  // Bot token was pulled from non-secret connection metadata.
  // Tools called `getMetadata<{ botToken: string }>()` internally.
  ```

  After:

  ```ts
  import { channels, tools } from '@mastra/connect';

  const projectId = 'proj_...';

  // Generated Discord tools — bot token now comes from the encrypted
  // `credentials.apiKey` on the `discord` connection.
  const toolResolver = tools({
    projectId,
    integrations: { discord: { connectionId: 'conn_...' } },
  });
  const discordTools = await toolResolver();

  // Discord channel — same `discord` connection, same credential.
  const channelResolver = await channels({
    projectId,
    integrations: {
      discord: { providerOptions: { commandScope: 'global' } },
    },
  });
  const providers = await channelResolver(); // providers.discord
  ```

### Patch Changes

- Updated dependencies [[`b0d2c38`](https://github.com/mastra-ai/mastra/commit/b0d2c387ec339229d878fdd9bbf6b6f87ec308b8), [`79b3c78`](https://github.com/mastra-ai/mastra/commit/79b3c7875c511a718526020e3442bca433787199), [`e5f53fe`](https://github.com/mastra-ai/mastra/commit/e5f53fe5965b22b274435bde05fd75f0b851e1e5), [`3b03b05`](https://github.com/mastra-ai/mastra/commit/3b03b054281496e07201284f686b20b4dc2c51b1), [`bcc2ceb`](https://github.com/mastra-ai/mastra/commit/bcc2ceb951d5259d09cde558dd6b86015b096d5c), [`832f57d`](https://github.com/mastra-ai/mastra/commit/832f57da36a03e5a90bf3ccc90e9df26ecf7d59d), [`edf1ce6`](https://github.com/mastra-ai/mastra/commit/edf1ce69cc703f917cd2ee06488293a1f1d45597), [`824eb7f`](https://github.com/mastra-ai/mastra/commit/824eb7fef2eb3a52a63c59c2b879c7211294e5ae), [`648a4f3`](https://github.com/mastra-ai/mastra/commit/648a4f3ec442416816173e5fd64b97efd930df8d), [`01ac36b`](https://github.com/mastra-ai/mastra/commit/01ac36bf59295cf16d7a86c04f5776a4f1c98132), [`4c1bc9d`](https://github.com/mastra-ai/mastra/commit/4c1bc9d87fb5545b190e7e691331576781bffecf), [`f6fb6bc`](https://github.com/mastra-ai/mastra/commit/f6fb6bc2b0efadd6b744b6f73f07aa9800e5fc07), [`b0d2b33`](https://github.com/mastra-ai/mastra/commit/b0d2b336efd2a023a9f29218b442b386e42248f9), [`196fd89`](https://github.com/mastra-ai/mastra/commit/196fd89df87b1675adcff0d4eeb1cd75965e40cb), [`3acf1e3`](https://github.com/mastra-ai/mastra/commit/3acf1e36e26835caac9c22764bc87ee536ef5a62), [`7a046c6`](https://github.com/mastra-ai/mastra/commit/7a046c6a75c27d9859d695a59f6b3e8a96f6bfc8), [`6efbfad`](https://github.com/mastra-ai/mastra/commit/6efbfad1d763f54a2b346579d43a67ad0d92ce42), [`1d94199`](https://github.com/mastra-ai/mastra/commit/1d94199fbb65d5acbcd0101bcbac96876e35cac4), [`3e7a81b`](https://github.com/mastra-ai/mastra/commit/3e7a81b4e9b2c9de440b85b315a8297418afbaca), [`a4b2030`](https://github.com/mastra-ai/mastra/commit/a4b2030f6a1cb7123530f99d06f2b9e461e63932), [`bb57489`](https://github.com/mastra-ai/mastra/commit/bb5748958b6d404619884f7e04a0d7619fdebae7), [`4ec3ccd`](https://github.com/mastra-ai/mastra/commit/4ec3ccde9924c27e7320f7bbe26c932731b7b4cd), [`b8be029`](https://github.com/mastra-ai/mastra/commit/b8be0295bf88782f95702e65349a714d03a787d1)]:
  - @mastra/core@1.75.0-alpha.2
  - @mastra/mcp@2.2.0-alpha.0

## 0.7.0-alpha.0

### Minor Changes

- Add Google Analytics (GA4) provider to `@mastra/connect` with 11 generated tools from the Nango integration-templates upstream: `archive-conversion-event`, `batch-run-reports`, `create-conversion-event`, `create-data-stream`, `create-property`, `get-metadata`, `run-pivot-report`, `run-realtime-report`, `run-report`, `update-data-stream`, and `update-property`. ([#25743](https://github.com/mastra-ai/mastra/pull/25743))

  Opt in by setting `MASTRA_GOOGLE_ANALYTICS_CONNECTION_ID` and selecting `google-analytics` in the `integrations` map.

### Patch Changes

- Updated dependencies [[`b54fda3`](https://github.com/mastra-ai/mastra/commit/b54fda3f30330d65e52bf34802f0aa4035e30ef8), [`06e3dcf`](https://github.com/mastra-ai/mastra/commit/06e3dcf59aa937d8d5ab4de61b87465dfe38a62d), [`06496a9`](https://github.com/mastra-ai/mastra/commit/06496a961baaa86178efe24be052107ea019d649), [`9d4f647`](https://github.com/mastra-ai/mastra/commit/9d4f647c52ac5701f04ff320399d01b4cc2f0942), [`b9c0fe5`](https://github.com/mastra-ai/mastra/commit/b9c0fe5e4cc4bc1758a7569837ae9e76a6e35839), [`847a426`](https://github.com/mastra-ai/mastra/commit/847a426fc2158fdec7c939e576e8072c7998f2e3), [`9131d74`](https://github.com/mastra-ai/mastra/commit/9131d7459cfbd67037b7ea2515fcf22b60c213f3), [`e1478fc`](https://github.com/mastra-ai/mastra/commit/e1478fc0cb9284f2e6fca7e582381c06749e2c06), [`077dc71`](https://github.com/mastra-ai/mastra/commit/077dc7181a69bd473319ce1c48f7fd2fcdf95b97), [`718207d`](https://github.com/mastra-ai/mastra/commit/718207d5cc37d625bea6ff290fe25a949d3594f6)]:
  - @mastra/core@1.75.0-alpha.0

## 0.6.0

### Minor Changes

- **Added Google Docs, Google Drive, and Google Sheets toolsets to @mastra/connect.** Agents connected through Mastra Cloud can now edit Google Docs (including PDF/DOCX/HTML/text export), manage Google Drive files, folders, permissions, and shared drives, and read and write Google Sheets, alongside the existing Gmail and Google Calendar toolsets. ([#25596](https://github.com/mastra-ai/mastra/pull/25596))

  **Added binary response support to the platform proxy.** Tool templates that need to fetch binary payloads (file exports, image downloads) can now pass `responseType: 'arraybuffer'` on a proxy request; the response body is returned as an `ArrayBuffer` instead of being parsed as JSON. This unlocks document-export tools such as Google Docs' `export-document`, and any future providers that ship binary-download actions.

### Patch Changes

- Provider errors that nest their message as `{ "error": { "message": "..." } }` (for example OpenAI) now include that message in the thrown error. A missing OpenAI batch now reports `Provider request failed (404): No such batch: batch_abc123` instead of `Provider request failed (404).` ([#25533](https://github.com/mastra-ai/mastra/pull/25533))

- Updated dependencies [[`bf8915a`](https://github.com/mastra-ai/mastra/commit/bf8915a00a4bc2cdacbbf94f6b9628cda5ad872c), [`42b8761`](https://github.com/mastra-ai/mastra/commit/42b8761d917453cfe9b0b189c51442a5398fbf27), [`c260e42`](https://github.com/mastra-ai/mastra/commit/c260e429ff30cc19859555985cacd5b70cfd63d9), [`2588009`](https://github.com/mastra-ai/mastra/commit/25880090300e3e5810057323ff22c743f090d315), [`9a30e77`](https://github.com/mastra-ai/mastra/commit/9a30e7768d3ac704e3940bae24b7aafc7eb6cf23), [`4e9f39b`](https://github.com/mastra-ai/mastra/commit/4e9f39b0be3b49e9df4586c08d4eec1b6ab5c37c), [`4228a4e`](https://github.com/mastra-ai/mastra/commit/4228a4e13b18f09b2c6281ebeec6ea76dbd9ba4d), [`c4c5397`](https://github.com/mastra-ai/mastra/commit/c4c539745afe736a4be0304784e3ec5d1a41f39b), [`9762b12`](https://github.com/mastra-ai/mastra/commit/9762b125c480ee8bdb887145f4044a69eb18e27f), [`c1a0491`](https://github.com/mastra-ai/mastra/commit/c1a049108588b49eff57461c4f294c9459397933), [`8cf6a36`](https://github.com/mastra-ai/mastra/commit/8cf6a364f74ae7d2807689519735974dc7e527b6), [`279d4a7`](https://github.com/mastra-ai/mastra/commit/279d4a7acba086eac37f49471ed30734eecec490), [`dbeb617`](https://github.com/mastra-ai/mastra/commit/dbeb617af5e3f7150ab412ea03f85d6869d49537), [`2302827`](https://github.com/mastra-ai/mastra/commit/2302827442eb5eb7d7039c70b61165b85a401c3b), [`bc826e8`](https://github.com/mastra-ai/mastra/commit/bc826e8fb1c0d0311b4675fcfcf5c4f6bc43efe6), [`3da569c`](https://github.com/mastra-ai/mastra/commit/3da569c2032b3ec32a818f47f942151926c8fd6a), [`23da871`](https://github.com/mastra-ai/mastra/commit/23da871c62bee9a4628d64afe8f3a154b8c7322b), [`c4b52a2`](https://github.com/mastra-ai/mastra/commit/c4b52a20b533b92cab1a0478e8bab66231cefb86), [`63b8630`](https://github.com/mastra-ai/mastra/commit/63b8630cf4f7f3b330c872a21ae0cfedf0b4978a), [`c3b3801`](https://github.com/mastra-ai/mastra/commit/c3b38019e60d41c4ef8cae328523e461dd45ea71), [`df91bae`](https://github.com/mastra-ai/mastra/commit/df91bae13d880242f755031cc4bcfbe2d3102c06), [`2f8cb4d`](https://github.com/mastra-ai/mastra/commit/2f8cb4d7237372a7dff899bf3b4cbf4060b007db), [`e8f60c7`](https://github.com/mastra-ai/mastra/commit/e8f60c762a8335071418aaf04db4363ac0120e3a), [`c260e42`](https://github.com/mastra-ai/mastra/commit/c260e429ff30cc19859555985cacd5b70cfd63d9), [`9d304f4`](https://github.com/mastra-ai/mastra/commit/9d304f452c761403a726a9a518d6678019af23ca), [`e9276f4`](https://github.com/mastra-ai/mastra/commit/e9276f45c6c1a222890334209d24e8917e4f6ad1), [`fab9ba1`](https://github.com/mastra-ai/mastra/commit/fab9ba1687199a8284ea51034d049fcd232fb7dd), [`8acf89f`](https://github.com/mastra-ai/mastra/commit/8acf89ff090ab4666de8fa1452239fbd4080b216), [`0b9e7bc`](https://github.com/mastra-ai/mastra/commit/0b9e7bc0839bcec59f9eaa014c759ae935454c45), [`270e05f`](https://github.com/mastra-ai/mastra/commit/270e05fec0ec934c564527e33d0f51768712ad79), [`beb81b1`](https://github.com/mastra-ai/mastra/commit/beb81b1b01740c79895049187dc96008723dab92), [`bc826e8`](https://github.com/mastra-ai/mastra/commit/bc826e8fb1c0d0311b4675fcfcf5c4f6bc43efe6), [`bc826e8`](https://github.com/mastra-ai/mastra/commit/bc826e8fb1c0d0311b4675fcfcf5c4f6bc43efe6), [`53a5c68`](https://github.com/mastra-ai/mastra/commit/53a5c68a20b2b38351120abe634b351630c1f41e), [`961c668`](https://github.com/mastra-ai/mastra/commit/961c6684ae23bfe1e014d14b9def61e9518fcdf0), [`ab42292`](https://github.com/mastra-ai/mastra/commit/ab42292369c62b847ae4039e4dcf07b0a1116966), [`bc826e8`](https://github.com/mastra-ai/mastra/commit/bc826e8fb1c0d0311b4675fcfcf5c4f6bc43efe6), [`5d8b27d`](https://github.com/mastra-ai/mastra/commit/5d8b27df7306759b7d065f8a968d4e250ceae7d4), [`9762b12`](https://github.com/mastra-ai/mastra/commit/9762b125c480ee8bdb887145f4044a69eb18e27f), [`0718aac`](https://github.com/mastra-ai/mastra/commit/0718aaccc12d5cc86b65088c329c56251a645dcc), [`d7c35a2`](https://github.com/mastra-ai/mastra/commit/d7c35a2fc17d692c4397c59d34f7cdbe4398cc3f), [`cdaf888`](https://github.com/mastra-ai/mastra/commit/cdaf88896503e3fe04465754a8a0a469ceb9d360)]:
  - @mastra/core@1.73.0
  - @mastra/telegram@0.2.1
  - @mastra/slack@1.7.1
  - @mastra/discord@1.2.1
  - @mastra/mcp@2.1.2

## 0.6.0-alpha.1

### Minor Changes

- **Added Google Docs, Google Drive, and Google Sheets toolsets to @mastra/connect.** Agents connected through Mastra Cloud can now edit Google Docs (including PDF/DOCX/HTML/text export), manage Google Drive files, folders, permissions, and shared drives, and read and write Google Sheets, alongside the existing Gmail and Google Calendar toolsets. ([#25596](https://github.com/mastra-ai/mastra/pull/25596))

  **Added binary response support to the platform proxy.** Tool templates that need to fetch binary payloads (file exports, image downloads) can now pass `responseType: 'arraybuffer'` on a proxy request; the response body is returned as an `ArrayBuffer` instead of being parsed as JSON. This unlocks document-export tools such as Google Docs' `export-document`, and any future providers that ship binary-download actions.

### Patch Changes

- Updated dependencies [[`bf8915a`](https://github.com/mastra-ai/mastra/commit/bf8915a00a4bc2cdacbbf94f6b9628cda5ad872c), [`2588009`](https://github.com/mastra-ai/mastra/commit/25880090300e3e5810057323ff22c743f090d315), [`4228a4e`](https://github.com/mastra-ai/mastra/commit/4228a4e13b18f09b2c6281ebeec6ea76dbd9ba4d), [`c4c5397`](https://github.com/mastra-ai/mastra/commit/c4c539745afe736a4be0304784e3ec5d1a41f39b), [`c1a0491`](https://github.com/mastra-ai/mastra/commit/c1a049108588b49eff57461c4f294c9459397933), [`8cf6a36`](https://github.com/mastra-ai/mastra/commit/8cf6a364f74ae7d2807689519735974dc7e527b6), [`dbeb617`](https://github.com/mastra-ai/mastra/commit/dbeb617af5e3f7150ab412ea03f85d6869d49537), [`2302827`](https://github.com/mastra-ai/mastra/commit/2302827442eb5eb7d7039c70b61165b85a401c3b), [`23da871`](https://github.com/mastra-ai/mastra/commit/23da871c62bee9a4628d64afe8f3a154b8c7322b), [`c3b3801`](https://github.com/mastra-ai/mastra/commit/c3b38019e60d41c4ef8cae328523e461dd45ea71), [`df91bae`](https://github.com/mastra-ai/mastra/commit/df91bae13d880242f755031cc4bcfbe2d3102c06), [`e8f60c7`](https://github.com/mastra-ai/mastra/commit/e8f60c762a8335071418aaf04db4363ac0120e3a), [`fab9ba1`](https://github.com/mastra-ai/mastra/commit/fab9ba1687199a8284ea51034d049fcd232fb7dd), [`8acf89f`](https://github.com/mastra-ai/mastra/commit/8acf89ff090ab4666de8fa1452239fbd4080b216), [`beb81b1`](https://github.com/mastra-ai/mastra/commit/beb81b1b01740c79895049187dc96008723dab92), [`53a5c68`](https://github.com/mastra-ai/mastra/commit/53a5c68a20b2b38351120abe634b351630c1f41e), [`961c668`](https://github.com/mastra-ai/mastra/commit/961c6684ae23bfe1e014d14b9def61e9518fcdf0), [`0718aac`](https://github.com/mastra-ai/mastra/commit/0718aaccc12d5cc86b65088c329c56251a645dcc), [`d7c35a2`](https://github.com/mastra-ai/mastra/commit/d7c35a2fc17d692c4397c59d34f7cdbe4398cc3f), [`cdaf888`](https://github.com/mastra-ai/mastra/commit/cdaf88896503e3fe04465754a8a0a469ceb9d360)]:
  - @mastra/core@1.73.0-alpha.1
  - @mastra/slack@1.7.1-alpha.1
  - @mastra/telegram@0.2.1-alpha.1

## 0.5.1-alpha.0

### Patch Changes

- Provider errors that nest their message as `{ "error": { "message": "..." } }` (for example OpenAI) now include that message in the thrown error. A missing OpenAI batch now reports `Provider request failed (404): No such batch: batch_abc123` instead of `Provider request failed (404).` ([#25533](https://github.com/mastra-ai/mastra/pull/25533))

- Updated dependencies [[`42b8761`](https://github.com/mastra-ai/mastra/commit/42b8761d917453cfe9b0b189c51442a5398fbf27), [`c260e42`](https://github.com/mastra-ai/mastra/commit/c260e429ff30cc19859555985cacd5b70cfd63d9), [`9a30e77`](https://github.com/mastra-ai/mastra/commit/9a30e7768d3ac704e3940bae24b7aafc7eb6cf23), [`4e9f39b`](https://github.com/mastra-ai/mastra/commit/4e9f39b0be3b49e9df4586c08d4eec1b6ab5c37c), [`9762b12`](https://github.com/mastra-ai/mastra/commit/9762b125c480ee8bdb887145f4044a69eb18e27f), [`279d4a7`](https://github.com/mastra-ai/mastra/commit/279d4a7acba086eac37f49471ed30734eecec490), [`bc826e8`](https://github.com/mastra-ai/mastra/commit/bc826e8fb1c0d0311b4675fcfcf5c4f6bc43efe6), [`3da569c`](https://github.com/mastra-ai/mastra/commit/3da569c2032b3ec32a818f47f942151926c8fd6a), [`c4b52a2`](https://github.com/mastra-ai/mastra/commit/c4b52a20b533b92cab1a0478e8bab66231cefb86), [`63b8630`](https://github.com/mastra-ai/mastra/commit/63b8630cf4f7f3b330c872a21ae0cfedf0b4978a), [`2f8cb4d`](https://github.com/mastra-ai/mastra/commit/2f8cb4d7237372a7dff899bf3b4cbf4060b007db), [`c260e42`](https://github.com/mastra-ai/mastra/commit/c260e429ff30cc19859555985cacd5b70cfd63d9), [`9d304f4`](https://github.com/mastra-ai/mastra/commit/9d304f452c761403a726a9a518d6678019af23ca), [`e9276f4`](https://github.com/mastra-ai/mastra/commit/e9276f45c6c1a222890334209d24e8917e4f6ad1), [`0b9e7bc`](https://github.com/mastra-ai/mastra/commit/0b9e7bc0839bcec59f9eaa014c759ae935454c45), [`270e05f`](https://github.com/mastra-ai/mastra/commit/270e05fec0ec934c564527e33d0f51768712ad79), [`bc826e8`](https://github.com/mastra-ai/mastra/commit/bc826e8fb1c0d0311b4675fcfcf5c4f6bc43efe6), [`bc826e8`](https://github.com/mastra-ai/mastra/commit/bc826e8fb1c0d0311b4675fcfcf5c4f6bc43efe6), [`ab42292`](https://github.com/mastra-ai/mastra/commit/ab42292369c62b847ae4039e4dcf07b0a1116966), [`bc826e8`](https://github.com/mastra-ai/mastra/commit/bc826e8fb1c0d0311b4675fcfcf5c4f6bc43efe6), [`5d8b27d`](https://github.com/mastra-ai/mastra/commit/5d8b27df7306759b7d065f8a968d4e250ceae7d4), [`9762b12`](https://github.com/mastra-ai/mastra/commit/9762b125c480ee8bdb887145f4044a69eb18e27f)]:
  - @mastra/core@1.73.0-alpha.0
  - @mastra/telegram@0.2.1-alpha.0
  - @mastra/slack@1.7.1-alpha.0
  - @mastra/discord@1.2.1-alpha.0
  - @mastra/mcp@2.1.2-alpha.0

## 0.5.0

### Minor Changes

- Added multi-connection support and a string-array shorthand to `@mastra/connect`. ([#24864](https://github.com/mastra-ai/mastra/pull/24864))

  **Multi-connection support:** when a provider has more than one active connection, tools are wrapped with a required `connection_name` input and a new `<provider>__list_connections` tool is exposed so agents can discover and select which connection to use. Single-connection behavior and explicit `connectionId` pins are unchanged. The wrapper preserves each inner tool's approval contract (`requireApproval` and, when the MCP server-level policy is a function, `needsApprovalFn`) so approval prompts still fire for multi-connection MCP tools; missing or unknown `connection_name` fails closed and requires approval.

  The helper key uses a double underscore (`<integrationId>__list_connections`) so it cannot collide with a real provider tool of the form `<integrationId>_<toolName>` (for example, WorkOS ships a real `workos_list_connections` tool that lists SSO connections).

  Previously, multi-active provider connections were skipped with a warning.

  ```ts
  // connect() returns a resolver; call it to load tools.
  const tools = await connect({ integrations: ['linear'] })();

  // Agent lists available connections.
  await tools.linear__list_connections.execute({}, {});
  // => { connections: [
  //      { name: 'Work', accountLabel: 'Work' },
  //      { name: 'Personal', accountLabel: 'Personal' },
  //    ] }

  // Agent calls tools with the chosen connection.
  await tools.linear_get_issue.execute({ connection_name: 'Work', id: 'LIN-123' }, {});
  ```

  **String-array shorthand for `integrations`:** you can now pass a plain array of integration ids when no per-provider overrides are needed. The object form still works whenever you need `allowTools`, `disallowTools`, `autoApproveTools`, `connectionId`, or `disabled`.

  ```ts
  // Shorthand
  connect({ integrations: ['linear', 'github'] });

  // Object form (unchanged)
  connect({
    integrations: {
      linear: { allowTools: ['linear_get_issue'] },
      github: {},
    },
  });
  ```

  **`disallowTools` per provider:** each provider now accepts either `allowTools` or `disallowTools` — `ConnectIntegrationOptions` is a mutually exclusive union, so setting both is a compile-time and runtime error. Use `disallowTools` when you want the whole toolset minus a few keys instead of an explicit allowlist.

  ```ts
  connect({
    integrations: {
      // Everything except the delete tool
      linear: { disallowTools: ['linear_delete_issue'] },
      // Explicit allowlist still works
      github: { allowTools: ['github_get_repo'] },
    },
  });
  ```

- `channels()` now returns a live channel resolver instead of a fixed provider map. Channel connections created or removed on the Mastra platform are picked up by a running server automatically — no redeploy needed. ([#25149](https://github.com/mastra-ai/mastra/pull/25149))

  ```typescript
  import { Mastra } from '@mastra/core/mastra';
  import { channels } from '@mastra/connect';

  export const mastra = new Mastra({
    channels: await channels({ projectId: 'my-project' }),
  });
  ```

  The resolver keeps one provider instance per integration, refreshes platform connections on a configurable `ttlMs` cache (30 seconds by default), and re-applies credentials when a connection changes. Slack credentials are fetched fresh from the platform before each app-management call, so tokens refreshed by the platform are always honored.

  If you previously awaited `channels()` and read providers off the result as a plain object, call the resolver instead: `const providers = await resolver()`.

  Requires `@mastra/core` 1.72.0 or later — the first release whose `Mastra` constructor accepts a `ChannelsResolver` (the peer dependency range has been raised to match). Older cores treat the resolver as a static provider record and fail at construction.

- Added 25 Microsoft Teams tools. Areas covered: ([#25361](https://github.com/mastra-ai/mastra/pull/25361))

  - **Teams** — create, get, list joined teams, list members, add and remove members
  - **Channels** — create, get, list, update, delete
  - **Channel messages** — send, get, list, reply, list replies
  - **Channel tabs** — create, list
  - **Chats** — create, get, list, send messages, get message, list messages, list members

  One `microsoft-teams` connection powers both these tools and the Teams channel — no extra bot token or app registration to wire up.

  ```ts
  import { createMicrosoftTeamsTools } from '@mastra/connect';

  const tools = createMicrosoftTeamsTools({ connectionId: 'conn_...' });
  ```

- `@mastra/slack`, `@mastra/telegram`, and `@mastra/discord` are now direct dependencies of `@mastra/connect`. Installing `@mastra/connect` is enough to use any channel with `channels()` — no separate channel package installs required. ([#25125](https://github.com/mastra-ai/mastra/pull/25125))

### Patch Changes

- Fixed Discord channel connections failing with `Discord rejected the bot token: 401: Unauthorized`. The Discord bot token is now read from the connection's metadata (`botToken`, following Nango's Discord convention) instead of the OAuth credential — Discord's OAuth exchange only yields a user Bearer token, which can never authenticate as a bot. A Discord connection without `botToken` metadata is skipped with a warning telling you to store the token on the connection. ([#25260](https://github.com/mastra-ai/mastra/pull/25260))

- Discord channel connections no longer require `applicationId` and `publicKey` on the platform connection. The bot token stored as the connection credential is enough — the provider resolves the rest from Discord automatically — so the "missing applicationId + publicKey" warning is gone. Connection metadata and `providerOptions` still work as explicit overrides. ([#25125](https://github.com/mastra-ai/mastra/pull/25125))

- Telegram channels now run in delegated credential mode: the provider receives a platform-backed `tokenResolver` instead of a static bot token, so a token re-pasted or rotated on the platform takes effect on the very next Bot API call without a snapshot refresh, and the bot token is never persisted in provider storage. ([#25272](https://github.com/mastra-ai/mastra/pull/25272))

  ```ts
  import { channels } from '@mastra/connect';

  // Telegram is wired automatically — the resolver reads the current
  // connection's api-key credential per Bot API call. No app-side config.
  const registrations = await channels({ projectId: process.env.MASTRA_PROJECT_ID! });
  ```

- Fixed Slack channel connections that failed with "Slack refresh token is invalid" when connecting an agent. The Mastra platform now manages the Slack credential refresh cycle, so `channels()` no longer competes with it over the single-use refresh token. ([#25125](https://github.com/mastra-ai/mastra/pull/25125))

- Updated dependencies [[`9ce3444`](https://github.com/mastra-ai/mastra/commit/9ce3444d1a6b17e72b0a20c74603abaf252a843e), [`af4aed5`](https://github.com/mastra-ai/mastra/commit/af4aed50ad96b340d82a67c3f01cbf358b156ab2), [`43fbe75`](https://github.com/mastra-ai/mastra/commit/43fbe75535650345cf61dee00cf3e7b3f5efaf7f), [`e1c3193`](https://github.com/mastra-ai/mastra/commit/e1c3193b18ca68e5cca27f7dce9b0381a6e7b95d), [`4375206`](https://github.com/mastra-ai/mastra/commit/4375206131ff701405a20326be660b2e8c3742f8), [`4601dfa`](https://github.com/mastra-ai/mastra/commit/4601dfac7c2bfdf04f041b1725c8ac4ae92a8d7d), [`77c6f1c`](https://github.com/mastra-ai/mastra/commit/77c6f1cf14ba9ba47257829646a4569c4462d12f), [`9773cb2`](https://github.com/mastra-ai/mastra/commit/9773cb2f22f307c8017f887af4a6728c4cb875c9), [`3d25340`](https://github.com/mastra-ai/mastra/commit/3d2534080417711d1baf2ad947d1205ca95a34cd), [`3b77788`](https://github.com/mastra-ai/mastra/commit/3b77788a08df1e754282d39c42823e6e1c5f2742), [`c3bc77c`](https://github.com/mastra-ai/mastra/commit/c3bc77ca9e1e665d9e0ad2bfd15a88ad71461f12), [`ebd03fd`](https://github.com/mastra-ai/mastra/commit/ebd03fd3bc93fe3930747956724252f7c8834826), [`63927e8`](https://github.com/mastra-ai/mastra/commit/63927e89c1b9db0fc87eef8503e3a03204f24b09), [`68cc668`](https://github.com/mastra-ai/mastra/commit/68cc66800e5ce6f5d62189fc7b5ef9d71cf80971), [`987257a`](https://github.com/mastra-ai/mastra/commit/987257a34cda8a153fe592c31d75fbb1dee55202), [`65a93a2`](https://github.com/mastra-ai/mastra/commit/65a93a2a3b1434d605a6a417cb83d2d58e16bfc0), [`fd92729`](https://github.com/mastra-ai/mastra/commit/fd92729380a29f2a0ec822e39f3c09eb9aaa5ac5), [`c3bc77c`](https://github.com/mastra-ai/mastra/commit/c3bc77ca9e1e665d9e0ad2bfd15a88ad71461f12), [`68cc668`](https://github.com/mastra-ai/mastra/commit/68cc66800e5ce6f5d62189fc7b5ef9d71cf80971), [`5e799d9`](https://github.com/mastra-ai/mastra/commit/5e799d9098c5c4d1078bf90647e95db699be11ea), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`afc53be`](https://github.com/mastra-ai/mastra/commit/afc53be4c95e83e8613f4e080b5a1926e63c5da6), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`2c57ba8`](https://github.com/mastra-ai/mastra/commit/2c57ba896b04215fface2a8216b88fe59cfdd041), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`93fe2d6`](https://github.com/mastra-ai/mastra/commit/93fe2d6a9e47861d90cc0fd0080aefdb8cabb612), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`781762b`](https://github.com/mastra-ai/mastra/commit/781762b2dcd0c8cc7f9b8ab73824ec45a5225db7), [`4d187b7`](https://github.com/mastra-ai/mastra/commit/4d187b79d7ecce4d2f357f5fe385b414a532ff19), [`cc0da13`](https://github.com/mastra-ai/mastra/commit/cc0da13b826d5f74213c4d8c470acf8698542249), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`2a28888`](https://github.com/mastra-ai/mastra/commit/2a28888f7dfee74f84ec548c9c222cfd1aa7f393), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`f6effda`](https://github.com/mastra-ai/mastra/commit/f6effdabafa9fc6388478b3e281ad4c457d4200b), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`ec005d5`](https://github.com/mastra-ai/mastra/commit/ec005d517ea10b7742e67f7e75bf89259d72c37e), [`f2c3f8c`](https://github.com/mastra-ai/mastra/commit/f2c3f8c74e1d7bc7baca5303b36320b0b361775c), [`ed67acc`](https://github.com/mastra-ai/mastra/commit/ed67acc3213d469ed69610c304c604693cfec383), [`0c23429`](https://github.com/mastra-ai/mastra/commit/0c23429515b5c307e8a5759f5be1ce20d09d2347), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`b33985e`](https://github.com/mastra-ai/mastra/commit/b33985eac3e019f58d3785c48ef85eae48b4e068), [`c64bf75`](https://github.com/mastra-ai/mastra/commit/c64bf752dec931f5f6c8b3d5afc91a8b9aa670d8), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`79c3b1f`](https://github.com/mastra-ai/mastra/commit/79c3b1fa4d470585a00558b317ed47db9b1decd4), [`4092ef2`](https://github.com/mastra-ai/mastra/commit/4092ef29aad09f2ba5f90c92a4d4d3bd444eae67), [`5f1efad`](https://github.com/mastra-ai/mastra/commit/5f1efad5c2230a4de715cad3f01859b4ff9d255b), [`32d71df`](https://github.com/mastra-ai/mastra/commit/32d71df2ce71573b40f9a62b8ac510ad6eadd859), [`7f4ce21`](https://github.com/mastra-ai/mastra/commit/7f4ce2190029710851d95f7b75a2fb724782483c), [`e62e372`](https://github.com/mastra-ai/mastra/commit/e62e3721356955f0a9fd3d723cee9fa0c160652b), [`4b5b212`](https://github.com/mastra-ai/mastra/commit/4b5b212f1c5caa40a2d02308806bbe610f194503), [`75c2ee1`](https://github.com/mastra-ai/mastra/commit/75c2ee1280a5441eb66c31f23a53a52b42244686), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`1fe1c2b`](https://github.com/mastra-ai/mastra/commit/1fe1c2b6f0b29481dca62a9199af751d594e3ea6), [`d3a7dba`](https://github.com/mastra-ai/mastra/commit/d3a7dbaeb0d027e1e47e4e4ddb2ede271a007e17), [`561e2a6`](https://github.com/mastra-ai/mastra/commit/561e2a6c8a44dbfd91eae390e14671462497cf85), [`64916c6`](https://github.com/mastra-ai/mastra/commit/64916c66e8d9dec107da2f81e7c1301471bf7bc3), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`444debd`](https://github.com/mastra-ai/mastra/commit/444debd7104ada74fa15d0e70703ee9be180fc75), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`1ba1588`](https://github.com/mastra-ai/mastra/commit/1ba158873dadf3d290b111981c3bc7ef95ab1d1c), [`9a35897`](https://github.com/mastra-ai/mastra/commit/9a3589783a40157759f939f5c63bba3c8aef1c1c), [`9997948`](https://github.com/mastra-ai/mastra/commit/99979482956903a2cd685b31f53370dd33074799), [`279a736`](https://github.com/mastra-ai/mastra/commit/279a736c62495cac0f247ab1402a8c80bccc892a), [`d3a22a7`](https://github.com/mastra-ai/mastra/commit/d3a22a78f12e094118ce80ec35b63987009644e2), [`56fef1c`](https://github.com/mastra-ai/mastra/commit/56fef1cdd92a671c3de2cc5e4a319c637f700cf4), [`8156816`](https://github.com/mastra-ai/mastra/commit/815681621dd88997608c5b7e8f0f87fe03cd1d18), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`4d40bd9`](https://github.com/mastra-ai/mastra/commit/4d40bd91ccb00db163365a319b5d82bfb56a9ace), [`5e799d9`](https://github.com/mastra-ai/mastra/commit/5e799d9098c5c4d1078bf90647e95db699be11ea), [`94ba70e`](https://github.com/mastra-ai/mastra/commit/94ba70ea6ba8a53f5e4010392bf3bbaecde7966d), [`d2f0cd7`](https://github.com/mastra-ai/mastra/commit/d2f0cd7c5d5f5f06cf5b65cf78a9f14ac052dbb1), [`6946c4d`](https://github.com/mastra-ai/mastra/commit/6946c4db91071cb43fb36514a42a1e4ce05c37ba), [`e4e0f90`](https://github.com/mastra-ai/mastra/commit/e4e0f9000d73396609ae2f2b6c31259ade43078c), [`7540eb1`](https://github.com/mastra-ai/mastra/commit/7540eb176c32ffbff45ccc64a8d8fce82ce42a94), [`c01f1ad`](https://github.com/mastra-ai/mastra/commit/c01f1ad358db0ab361fdb1b2f4f77c88540c2671), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`b537ab1`](https://github.com/mastra-ai/mastra/commit/b537ab14714870e058775530bc55b37c9115613f), [`a7895fc`](https://github.com/mastra-ai/mastra/commit/a7895fce693e499c08c4784c57d4c4f46c0e1ccb), [`d8fcd39`](https://github.com/mastra-ai/mastra/commit/d8fcd397230a83f5fe9ef16e6b41237f057c2c29), [`5197f81`](https://github.com/mastra-ai/mastra/commit/5197f81d6a5641f80f0ee6596ac085653b38cca3), [`1eccabc`](https://github.com/mastra-ai/mastra/commit/1eccabc1b95daec65ed84f1179157b1ca0305448), [`caf94f9`](https://github.com/mastra-ai/mastra/commit/caf94f9c1927f737370b6118264bd16c7210a765), [`9623397`](https://github.com/mastra-ai/mastra/commit/96233975b75135852c9b1616b91fd8cb54c77a53), [`5036e61`](https://github.com/mastra-ai/mastra/commit/5036e6179bee4105ad8f1fc57d315f78024565f4), [`4375206`](https://github.com/mastra-ai/mastra/commit/4375206131ff701405a20326be660b2e8c3742f8), [`676fcbf`](https://github.com/mastra-ai/mastra/commit/676fcbfc5f770ee45560c7b558b17ad5ff25d9e7), [`6c9f7ab`](https://github.com/mastra-ai/mastra/commit/6c9f7abf9bdce0a52450398b31d497519465bb80), [`d9790fd`](https://github.com/mastra-ai/mastra/commit/d9790fd00d95063de288560f6a0d2bac8f57cc4d), [`4375206`](https://github.com/mastra-ai/mastra/commit/4375206131ff701405a20326be660b2e8c3742f8), [`91196d5`](https://github.com/mastra-ai/mastra/commit/91196d5a6d582c0f494622d0378f33e22d881659), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0c2fe6c`](https://github.com/mastra-ai/mastra/commit/0c2fe6c00909795234270c8ea2c2c53882d63798), [`5e799d9`](https://github.com/mastra-ai/mastra/commit/5e799d9098c5c4d1078bf90647e95db699be11ea), [`f36019c`](https://github.com/mastra-ai/mastra/commit/f36019c24193e0d29f920663851198bf45e3d12f), [`5026973`](https://github.com/mastra-ai/mastra/commit/50269736f432cee1170627b2b6f88ba1431e837f), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`4edc93d`](https://github.com/mastra-ai/mastra/commit/4edc93dedadb89686aad75a4853cb0aa807d256e), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`0be9960`](https://github.com/mastra-ai/mastra/commit/0be9960226ee1734e7ea0baecb5d13035f980b11), [`dd01709`](https://github.com/mastra-ai/mastra/commit/dd01709f780562f9ff8c72d977f3da5ae265970e), [`d4e350a`](https://github.com/mastra-ai/mastra/commit/d4e350a5c1e29a7da5a22da52ed1f33431403012)]:
  - @mastra/core@1.72.0
  - @mastra/slack@1.7.0
  - @mastra/discord@1.2.0
  - @mastra/mcp@2.1.1
  - @mastra/telegram@0.2.0

## 0.5.0-alpha.3

### Minor Changes

- Added multi-connection support and a string-array shorthand to `@mastra/connect`. ([#24864](https://github.com/mastra-ai/mastra/pull/24864))

  **Multi-connection support:** when a provider has more than one active connection, tools are wrapped with a required `connection_name` input and a new `<provider>__list_connections` tool is exposed so agents can discover and select which connection to use. Single-connection behavior and explicit `connectionId` pins are unchanged. The wrapper preserves each inner tool's approval contract (`requireApproval` and, when the MCP server-level policy is a function, `needsApprovalFn`) so approval prompts still fire for multi-connection MCP tools; missing or unknown `connection_name` fails closed and requires approval.

  The helper key uses a double underscore (`<integrationId>__list_connections`) so it cannot collide with a real provider tool of the form `<integrationId>_<toolName>` (for example, WorkOS ships a real `workos_list_connections` tool that lists SSO connections).

  Previously, multi-active provider connections were skipped with a warning.

  ```ts
  // connect() returns a resolver; call it to load tools.
  const tools = await connect({ integrations: ['linear'] })();

  // Agent lists available connections.
  await tools.linear__list_connections.execute({}, {});
  // => { connections: [
  //      { name: 'Work', accountLabel: 'Work' },
  //      { name: 'Personal', accountLabel: 'Personal' },
  //    ] }

  // Agent calls tools with the chosen connection.
  await tools.linear_get_issue.execute({ connection_name: 'Work', id: 'LIN-123' }, {});
  ```

  **String-array shorthand for `integrations`:** you can now pass a plain array of integration ids when no per-provider overrides are needed. The object form still works whenever you need `allowTools`, `disallowTools`, `autoApproveTools`, `connectionId`, or `disabled`.

  ```ts
  // Shorthand
  connect({ integrations: ['linear', 'github'] });

  // Object form (unchanged)
  connect({
    integrations: {
      linear: { allowTools: ['linear_get_issue'] },
      github: {},
    },
  });
  ```

  **`disallowTools` per provider:** each provider now accepts either `allowTools` or `disallowTools` — `ConnectIntegrationOptions` is a mutually exclusive union, so setting both is a compile-time and runtime error. Use `disallowTools` when you want the whole toolset minus a few keys instead of an explicit allowlist.

  ```ts
  connect({
    integrations: {
      // Everything except the delete tool
      linear: { disallowTools: ['linear_delete_issue'] },
      // Explicit allowlist still works
      github: { allowTools: ['github_get_repo'] },
    },
  });
  ```

- Added 25 Microsoft Teams tools. Areas covered: ([#25361](https://github.com/mastra-ai/mastra/pull/25361))

  - **Teams** — create, get, list joined teams, list members, add and remove members
  - **Channels** — create, get, list, update, delete
  - **Channel messages** — send, get, list, reply, list replies
  - **Channel tabs** — create, list
  - **Chats** — create, get, list, send messages, get message, list messages, list members

  One `microsoft-teams` connection powers both these tools and the Teams channel — no extra bot token or app registration to wire up.

  ```ts
  import { createMicrosoftTeamsTools } from '@mastra/connect';

  const tools = createMicrosoftTeamsTools({ connectionId: 'conn_...' });
  ```

### Patch Changes

- Telegram channels now run in delegated credential mode: the provider receives a platform-backed `tokenResolver` instead of a static bot token, so a token re-pasted or rotated on the platform takes effect on the very next Bot API call without a snapshot refresh, and the bot token is never persisted in provider storage. ([#25272](https://github.com/mastra-ai/mastra/pull/25272))

  ```ts
  import { channels } from '@mastra/connect';

  // Telegram is wired automatically — the resolver reads the current
  // connection's api-key credential per Bot API call. No app-side config.
  const registrations = await channels({ projectId: process.env.MASTRA_PROJECT_ID! });
  ```

- Updated dependencies [[`ed67acc`](https://github.com/mastra-ai/mastra/commit/ed67acc3213d469ed69610c304c604693cfec383), [`5f1efad`](https://github.com/mastra-ai/mastra/commit/5f1efad5c2230a4de715cad3f01859b4ff9d255b), [`75c2ee1`](https://github.com/mastra-ai/mastra/commit/75c2ee1280a5441eb66c31f23a53a52b42244686), [`9a35897`](https://github.com/mastra-ai/mastra/commit/9a3589783a40157759f939f5c63bba3c8aef1c1c), [`d3a22a7`](https://github.com/mastra-ai/mastra/commit/d3a22a78f12e094118ce80ec35b63987009644e2), [`e4e0f90`](https://github.com/mastra-ai/mastra/commit/e4e0f9000d73396609ae2f2b6c31259ade43078c), [`1eccabc`](https://github.com/mastra-ai/mastra/commit/1eccabc1b95daec65ed84f1179157b1ca0305448), [`caf94f9`](https://github.com/mastra-ai/mastra/commit/caf94f9c1927f737370b6118264bd16c7210a765), [`6c9f7ab`](https://github.com/mastra-ai/mastra/commit/6c9f7abf9bdce0a52450398b31d497519465bb80), [`91196d5`](https://github.com/mastra-ai/mastra/commit/91196d5a6d582c0f494622d0378f33e22d881659), [`f36019c`](https://github.com/mastra-ai/mastra/commit/f36019c24193e0d29f920663851198bf45e3d12f)]:
  - @mastra/core@1.72.0-alpha.10
  - @mastra/telegram@0.2.0-alpha.0

## 0.5.0-alpha.2

### Patch Changes

- Updated dependencies [[`9ce3444`](https://github.com/mastra-ai/mastra/commit/9ce3444d1a6b17e72b0a20c74603abaf252a843e), [`3b77788`](https://github.com/mastra-ai/mastra/commit/3b77788a08df1e754282d39c42823e6e1c5f2742), [`987257a`](https://github.com/mastra-ai/mastra/commit/987257a34cda8a153fe592c31d75fbb1dee55202), [`65a93a2`](https://github.com/mastra-ai/mastra/commit/65a93a2a3b1434d605a6a417cb83d2d58e16bfc0), [`fd92729`](https://github.com/mastra-ai/mastra/commit/fd92729380a29f2a0ec822e39f3c09eb9aaa5ac5), [`79c3b1f`](https://github.com/mastra-ai/mastra/commit/79c3b1fa4d470585a00558b317ed47db9b1decd4), [`4092ef2`](https://github.com/mastra-ai/mastra/commit/4092ef29aad09f2ba5f90c92a4d4d3bd444eae67), [`e62e372`](https://github.com/mastra-ai/mastra/commit/e62e3721356955f0a9fd3d723cee9fa0c160652b), [`5026973`](https://github.com/mastra-ai/mastra/commit/50269736f432cee1170627b2b6f88ba1431e837f)]:
  - @mastra/core@1.72.0-alpha.7
  - @mastra/mcp@2.1.1-alpha.0

## 0.5.0-alpha.1

### Patch Changes

- Fixed Discord channel connections failing with `Discord rejected the bot token: 401: Unauthorized`. The Discord bot token is now read from the connection's metadata (`botToken`, following Nango's Discord convention) instead of the OAuth credential — Discord's OAuth exchange only yields a user Bearer token, which can never authenticate as a bot. A Discord connection without `botToken` metadata is skipped with a warning telling you to store the token on the connection. ([#25260](https://github.com/mastra-ai/mastra/pull/25260))

- Updated dependencies [[`43fbe75`](https://github.com/mastra-ai/mastra/commit/43fbe75535650345cf61dee00cf3e7b3f5efaf7f), [`ebd03fd`](https://github.com/mastra-ai/mastra/commit/ebd03fd3bc93fe3930747956724252f7c8834826), [`2c57ba8`](https://github.com/mastra-ai/mastra/commit/2c57ba896b04215fface2a8216b88fe59cfdd041), [`f6effda`](https://github.com/mastra-ai/mastra/commit/f6effdabafa9fc6388478b3e281ad4c457d4200b), [`7f4ce21`](https://github.com/mastra-ai/mastra/commit/7f4ce2190029710851d95f7b75a2fb724782483c), [`1ba1588`](https://github.com/mastra-ai/mastra/commit/1ba158873dadf3d290b111981c3bc7ef95ab1d1c), [`b537ab1`](https://github.com/mastra-ai/mastra/commit/b537ab14714870e058775530bc55b37c9115613f), [`d4e350a`](https://github.com/mastra-ai/mastra/commit/d4e350a5c1e29a7da5a22da52ed1f33431403012)]:
  - @mastra/core@1.72.0-alpha.5

## 0.5.0-alpha.0

### Minor Changes

- `channels()` now returns a live channel resolver instead of a fixed provider map. Channel connections created or removed on the Mastra platform are picked up by a running server automatically — no redeploy needed. ([#25149](https://github.com/mastra-ai/mastra/pull/25149))

  ```typescript
  import { Mastra } from '@mastra/core/mastra';
  import { channels } from '@mastra/connect';

  export const mastra = new Mastra({
    channels: await channels({ projectId: 'my-project' }),
  });
  ```

  The resolver keeps one provider instance per integration, refreshes platform connections on a configurable `ttlMs` cache (30 seconds by default), and re-applies credentials when a connection changes. Slack credentials are fetched fresh from the platform before each app-management call, so tokens refreshed by the platform are always honored.

  If you previously awaited `channels()` and read providers off the result as a plain object, call the resolver instead: `const providers = await resolver()`.

  Requires `@mastra/core` 1.72.0 or later — the first release whose `Mastra` constructor accepts a `ChannelsResolver` (the peer dependency range has been raised to match). Older cores treat the resolver as a static provider record and fail at construction.

- `@mastra/slack`, `@mastra/telegram`, and `@mastra/discord` are now direct dependencies of `@mastra/connect`. Installing `@mastra/connect` is enough to use any channel with `channels()` — no separate channel package installs required. ([#25125](https://github.com/mastra-ai/mastra/pull/25125))

### Patch Changes

- Discord channel connections no longer require `applicationId` and `publicKey` on the platform connection. The bot token stored as the connection credential is enough — the provider resolves the rest from Discord automatically — so the "missing applicationId + publicKey" warning is gone. Connection metadata and `providerOptions` still work as explicit overrides. ([#25125](https://github.com/mastra-ai/mastra/pull/25125))

- Fixed Slack channel connections that failed with "Slack refresh token is invalid" when connecting an agent. The Mastra platform now manages the Slack credential refresh cycle, so `channels()` no longer competes with it over the single-use refresh token. ([#25125](https://github.com/mastra-ai/mastra/pull/25125))

- Updated dependencies [[`c3bc77c`](https://github.com/mastra-ai/mastra/commit/c3bc77ca9e1e665d9e0ad2bfd15a88ad71461f12), [`68cc668`](https://github.com/mastra-ai/mastra/commit/68cc66800e5ce6f5d62189fc7b5ef9d71cf80971), [`c3bc77c`](https://github.com/mastra-ai/mastra/commit/c3bc77ca9e1e665d9e0ad2bfd15a88ad71461f12), [`68cc668`](https://github.com/mastra-ai/mastra/commit/68cc66800e5ce6f5d62189fc7b5ef9d71cf80971), [`781762b`](https://github.com/mastra-ai/mastra/commit/781762b2dcd0c8cc7f9b8ab73824ec45a5225db7), [`cc0da13`](https://github.com/mastra-ai/mastra/commit/cc0da13b826d5f74213c4d8c470acf8698542249), [`f2c3f8c`](https://github.com/mastra-ai/mastra/commit/f2c3f8c74e1d7bc7baca5303b36320b0b361775c), [`1fe1c2b`](https://github.com/mastra-ai/mastra/commit/1fe1c2b6f0b29481dca62a9199af751d594e3ea6), [`279a736`](https://github.com/mastra-ai/mastra/commit/279a736c62495cac0f247ab1402a8c80bccc892a), [`4edc93d`](https://github.com/mastra-ai/mastra/commit/4edc93dedadb89686aad75a4853cb0aa807d256e)]:
  - @mastra/slack@1.7.0-alpha.0
  - @mastra/core@1.72.0-alpha.2
  - @mastra/discord@1.2.0-alpha.0

## 0.4.0

### Minor Changes

- Add `environment()` for sandboxed agents. Materialize provider credentials from your project's Platform connections into a `{ env, onStart }` pair that any sandbox provider (e2b, Modal, Daytona, Docker, subprocess) can consume — so CLI tooling inside the sandbox is authenticated without hand-wiring tokens per agent. ([#24912](https://github.com/mastra-ai/mastra/pull/24912))

  ```ts
  import { environment } from '@mastra/connect';

  const env = environment({
    projectId: process.env.MASTRA_PROJECT_ID,
    client: { accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN },
  });

  const { env: envVars, onStart } = await env();

  await sandbox.start({ env: envVars, onStart });
  ```

  `environment()` shares its resolution model with `connect()`: same `projectId`, `client`, and per-provider `integrations` overrides (`connectionId` to pin, `disabled: true` to exclude). GitHub is the first provider with an env contributor — its OAuth token is exported as `GH_TOKEN`/`GITHUB_TOKEN` so both `gh` and `git` HTTPS authenticate as the connected user, and `onStart` installs a git credential helper that reads the token from the environment rather than baking it into git config.

### Patch Changes

- Updated dependencies [[`d47a70d`](https://github.com/mastra-ai/mastra/commit/d47a70d14aa2486089115069416fb0a9cac5eef5), [`fc7d2c1`](https://github.com/mastra-ai/mastra/commit/fc7d2c102e911f43f70f425e67c970231ea19363), [`4607046`](https://github.com/mastra-ai/mastra/commit/460704663e2869183e7dfff7efec49a4f2f47503), [`1e435dc`](https://github.com/mastra-ai/mastra/commit/1e435dc84a9c1b35aa58d0ab9b14ff39fe13aab0), [`9ba23a2`](https://github.com/mastra-ai/mastra/commit/9ba23a23893622b72c76189199d02432590606c1), [`b757896`](https://github.com/mastra-ai/mastra/commit/b757896872edd74f71ec104be92273c5406265da), [`1640470`](https://github.com/mastra-ai/mastra/commit/1640470792c1138f91f543526b3a516a948cf129), [`7f64865`](https://github.com/mastra-ai/mastra/commit/7f648656d2b24b214a899e8835b8286333c80a19), [`f751e65`](https://github.com/mastra-ai/mastra/commit/f751e659f496e5e53ed38632c59c296fec2ccbe5)]:
  - @mastra/discord@1.1.0
  - @mastra/core@1.71.0
  - @mastra/telegram@0.1.3

## 0.4.0-alpha.0

### Minor Changes

- Add `environment()` for sandboxed agents. Materialize provider credentials from your project's Platform connections into a `{ env, onStart }` pair that any sandbox provider (e2b, Modal, Daytona, Docker, subprocess) can consume — so CLI tooling inside the sandbox is authenticated without hand-wiring tokens per agent. ([#24912](https://github.com/mastra-ai/mastra/pull/24912))

  ```ts
  import { environment } from '@mastra/connect';

  const env = environment({
    projectId: process.env.MASTRA_PROJECT_ID,
    client: { accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN },
  });

  const { env: envVars, onStart } = await env();

  await sandbox.start({ env: envVars, onStart });
  ```

  `environment()` shares its resolution model with `connect()`: same `projectId`, `client`, and per-provider `integrations` overrides (`connectionId` to pin, `disabled: true` to exclude). GitHub is the first provider with an env contributor — its OAuth token is exported as `GH_TOKEN`/`GITHUB_TOKEN` so both `gh` and `git` HTTPS authenticate as the connected user, and `onStart` installs a git credential helper that reads the token from the environment rather than baking it into git config.

### Patch Changes

- Updated dependencies [[`d47a70d`](https://github.com/mastra-ai/mastra/commit/d47a70d14aa2486089115069416fb0a9cac5eef5), [`fc7d2c1`](https://github.com/mastra-ai/mastra/commit/fc7d2c102e911f43f70f425e67c970231ea19363), [`4607046`](https://github.com/mastra-ai/mastra/commit/460704663e2869183e7dfff7efec49a4f2f47503), [`1e435dc`](https://github.com/mastra-ai/mastra/commit/1e435dc84a9c1b35aa58d0ab9b14ff39fe13aab0), [`9ba23a2`](https://github.com/mastra-ai/mastra/commit/9ba23a23893622b72c76189199d02432590606c1), [`1640470`](https://github.com/mastra-ai/mastra/commit/1640470792c1138f91f543526b3a516a948cf129)]:
  - @mastra/discord@1.1.0-alpha.0
  - @mastra/core@1.71.0-alpha.1
  - @mastra/telegram@0.1.3-alpha.0

## 0.3.1

### Patch Changes

- Updated dependencies [[`bfde500`](https://github.com/mastra-ai/mastra/commit/bfde5009d1d9bdbce241132b3df9e638ad805fab), [`04233fd`](https://github.com/mastra-ai/mastra/commit/04233fdc197e1d9a4b13e9d182447df283ea1850), [`574a55c`](https://github.com/mastra-ai/mastra/commit/574a55cd26cc2171f61906e0f090c817032c9603), [`e33a488`](https://github.com/mastra-ai/mastra/commit/e33a488ec308b7742e2bf66528873767f802c957), [`fc0ee2b`](https://github.com/mastra-ai/mastra/commit/fc0ee2b7d6d33bd5dd80f7338a5a90ec615b1235), [`9544a15`](https://github.com/mastra-ai/mastra/commit/9544a158e9bf110b3873b74b2c368616015244ee), [`22ed0d9`](https://github.com/mastra-ai/mastra/commit/22ed0d9f0f399ca29cf66e847795784018e6b79c), [`68fece5`](https://github.com/mastra-ai/mastra/commit/68fece5b724be17ab9bbfaa132468c5afa866b39), [`e7d378f`](https://github.com/mastra-ai/mastra/commit/e7d378f16e68b9ec1268a71960ecf102f86cd437), [`8adceb5`](https://github.com/mastra-ai/mastra/commit/8adceb53a48bb1b628ba839665e736b062b0d58f), [`e675e83`](https://github.com/mastra-ai/mastra/commit/e675e83c29d1c69ee334985725c5ce78ac5dcd6f), [`f9ffd28`](https://github.com/mastra-ai/mastra/commit/f9ffd2825c3cb21145b361f06c96f3c35c07bce2), [`5e4edbe`](https://github.com/mastra-ai/mastra/commit/5e4edbe212a714cc659203964f60e44988c7171f), [`7465c16`](https://github.com/mastra-ai/mastra/commit/7465c166894c5a0628634f564c62a26322654f9e), [`9f349e3`](https://github.com/mastra-ai/mastra/commit/9f349e34a1bc6e1011c471ad305068d95966ae35), [`c593409`](https://github.com/mastra-ai/mastra/commit/c59340998206b7273747d5b5281a09ab26535f81), [`4cb2f12`](https://github.com/mastra-ai/mastra/commit/4cb2f12d05b0de71a22127a76a16c1732bb674ec), [`3601e57`](https://github.com/mastra-ai/mastra/commit/3601e57cd8a4d2ca6f68d460c527c472a19f612d), [`ac426a0`](https://github.com/mastra-ai/mastra/commit/ac426a0f015e0d234f1394505c0b0795dc03ebed), [`cf98812`](https://github.com/mastra-ai/mastra/commit/cf98812b7e9b511bc45a8641047ad7b91fee6abf), [`cf98812`](https://github.com/mastra-ai/mastra/commit/cf98812b7e9b511bc45a8641047ad7b91fee6abf), [`68695fd`](https://github.com/mastra-ai/mastra/commit/68695fdc4b92cdf67c7fcf36603fa3c59e1bc10e), [`c35feed`](https://github.com/mastra-ai/mastra/commit/c35feedf99a55ad404657a1cebf0c298f36ab82e), [`2d73b0f`](https://github.com/mastra-ai/mastra/commit/2d73b0f52801be76691bab1204f133de1d631208), [`9a2db9a`](https://github.com/mastra-ai/mastra/commit/9a2db9ac12c7b5e24a44841d47a7f7ff17d3f504), [`ff6487e`](https://github.com/mastra-ai/mastra/commit/ff6487e163c4e4fcde950352e6598961b037dd1a)]:
  - @mastra/core@1.70.0
  - @mastra/mcp@2.1.0

## 0.3.1-alpha.0

### Patch Changes

- Updated dependencies [[`bfde500`](https://github.com/mastra-ai/mastra/commit/bfde5009d1d9bdbce241132b3df9e638ad805fab), [`f9ffd28`](https://github.com/mastra-ai/mastra/commit/f9ffd2825c3cb21145b361f06c96f3c35c07bce2), [`c593409`](https://github.com/mastra-ai/mastra/commit/c59340998206b7273747d5b5281a09ab26535f81), [`cf98812`](https://github.com/mastra-ai/mastra/commit/cf98812b7e9b511bc45a8641047ad7b91fee6abf), [`cf98812`](https://github.com/mastra-ai/mastra/commit/cf98812b7e9b511bc45a8641047ad7b91fee6abf), [`68695fd`](https://github.com/mastra-ai/mastra/commit/68695fdc4b92cdf67c7fcf36603fa3c59e1bc10e)]:
  - @mastra/core@1.70.0-alpha.0
  - @mastra/mcp@2.1.0-alpha.0

## 0.3.0

### Minor Changes

- Added ten generated tool providers to @mastra/connect: Slack, GitHub, Google Mail, Google Calendar, Fireflies, PostHog, Stripe, Discord, Twitter/X, and HubSpot. Each ships checked-in tools generated from Nango integration templates, including new agent-focused actions (PostHog HogQL queries, Stripe balance/dispute/coupon/account reads, GitHub tags and trees, Slack Connect shared-channel invites, Twitter search and following lookups, HubSpot form submission). Attach a provider connection in Mastra Platform and the tools resolve through connect() with no extra configuration: ([#24606](https://github.com/mastra-ai/mastra/pull/24606))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { connect } from '@mastra/connect';

  const agent = new Agent({
    id: 'ops-agent',
    model: 'anthropic/claude-sonnet-4-6',
    tools: connect(),
  });
  ```

### Patch Changes

- Generated `@mastra/connect` providers now cover more of the upstream template catalog. Actions that authenticate with the raw connection credential — token-introspection endpoints, for example — are generated instead of skipped, and actions that validate their input with the template validation helper are generated too. The credential is fetched from the platform only for the specific actions that read it. Under the hood this extends the platform proxy runtime and the provider generator; agents consume the resulting tools through the normal provider workflow with no API changes: ([#24605](https://github.com/mastra-ai/mastra/pull/24605))

  ```typescript
  import { Agent } from '@mastra/core/agent';
  import { connect } from '@mastra/connect';

  const assistant = new Agent({
    id: 'assistant',
    name: 'Assistant',
    instructions: 'Help with connected services.',
    model: 'anthropic/claude-sonnet-4-6',
    tools: connect(), // tools for every connected provider, resolved per request
  });
  ```

- Updated dependencies [[`7fefefd`](https://github.com/mastra-ai/mastra/commit/7fefefdcb91e15f8bf60b5b2148ef27cf1352faf), [`251eb56`](https://github.com/mastra-ai/mastra/commit/251eb5674e8e32855af6925d7fd1cd337aa5ea7d), [`e0fd937`](https://github.com/mastra-ai/mastra/commit/e0fd937e84fa6dd7e82b7b55b039a4191e61aa5c), [`f7180bd`](https://github.com/mastra-ai/mastra/commit/f7180bdd52b4ffaa9f053b8495c6c8b8c530de2a), [`f9ea7b2`](https://github.com/mastra-ai/mastra/commit/f9ea7b2d2f1e925b357fd71fe18ab26d3b00feae), [`fc3ee16`](https://github.com/mastra-ai/mastra/commit/fc3ee1604c0ec0a98e5051585e3d201b5699abbe), [`26ed7ad`](https://github.com/mastra-ai/mastra/commit/26ed7ad111927211231a995346b9b561d4baa8e2), [`ecc642d`](https://github.com/mastra-ai/mastra/commit/ecc642d0a6ca2e938f92129726a4278471924124), [`1ed77dd`](https://github.com/mastra-ai/mastra/commit/1ed77dd7176e2f41ea2bf74f5ab0e4d1899c38e5), [`18863ae`](https://github.com/mastra-ai/mastra/commit/18863ae95c87218b8163e28d9826883cf4edf02b), [`c61d52c`](https://github.com/mastra-ai/mastra/commit/c61d52c338dbd77f3e8f0e7487f44b1f0a0d1350), [`32a9682`](https://github.com/mastra-ai/mastra/commit/32a96824a9ff31c3596fdb1a2789b946eba152cc), [`9ce6bc9`](https://github.com/mastra-ai/mastra/commit/9ce6bc9107b5fe81dffe8a155dded9b0471013b5), [`fc3ee16`](https://github.com/mastra-ai/mastra/commit/fc3ee1604c0ec0a98e5051585e3d201b5699abbe), [`725d46b`](https://github.com/mastra-ai/mastra/commit/725d46b4b7eaf5a3f3ef2f3fbbe8ee8909cb2c9b), [`6e21835`](https://github.com/mastra-ai/mastra/commit/6e2183502250ee5325fc834d80f4d0584916f54e), [`fc3ee16`](https://github.com/mastra-ai/mastra/commit/fc3ee1604c0ec0a98e5051585e3d201b5699abbe), [`70cd0d8`](https://github.com/mastra-ai/mastra/commit/70cd0d80373346b4d04ebf913851ade37aa807ed), [`3802d6f`](https://github.com/mastra-ai/mastra/commit/3802d6f7dbf8c27b1f84b48c6c7c2efa6c4f0d03), [`2a83258`](https://github.com/mastra-ai/mastra/commit/2a832580e3cf3efcdb4be3355eaa9a02929b3a2c), [`fc3ee16`](https://github.com/mastra-ai/mastra/commit/fc3ee1604c0ec0a98e5051585e3d201b5699abbe)]:
  - @mastra/core@1.69.0

## 0.3.0-alpha.0

### Minor Changes

- Added ten generated tool providers to @mastra/connect: Slack, GitHub, Google Mail, Google Calendar, Fireflies, PostHog, Stripe, Discord, Twitter/X, and HubSpot. Each ships checked-in tools generated from Nango integration templates, including new agent-focused actions (PostHog HogQL queries, Stripe balance/dispute/coupon/account reads, GitHub tags and trees, Slack Connect shared-channel invites, Twitter search and following lookups, HubSpot form submission). Attach a provider connection in Mastra Platform and the tools resolve through connect() with no extra configuration: ([#24606](https://github.com/mastra-ai/mastra/pull/24606))

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { connect } from '@mastra/connect';

  const agent = new Agent({
    id: 'ops-agent',
    model: 'anthropic/claude-sonnet-4-6',
    tools: connect(),
  });
  ```

### Patch Changes

- Generated `@mastra/connect` providers now cover more of the upstream template catalog. Actions that authenticate with the raw connection credential — token-introspection endpoints, for example — are generated instead of skipped, and actions that validate their input with the template validation helper are generated too. The credential is fetched from the platform only for the specific actions that read it. Under the hood this extends the platform proxy runtime and the provider generator; agents consume the resulting tools through the normal provider workflow with no API changes: ([#24605](https://github.com/mastra-ai/mastra/pull/24605))

  ```typescript
  import { Agent } from '@mastra/core/agent';
  import { connect } from '@mastra/connect';

  const assistant = new Agent({
    id: 'assistant',
    name: 'Assistant',
    instructions: 'Help with connected services.',
    model: 'anthropic/claude-sonnet-4-6',
    tools: connect(), // tools for every connected provider, resolved per request
  });
  ```

- Updated dependencies:
  - @mastra/core@1.69.0-alpha.1

## 0.2.0

### Minor Changes

- Added the generated Linear provider with 46 tools for issues, projects, cycles, teams, users, workflow states, comments, attachments, relations, and labels. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

  `connect()` now automatically exposes the Linear toolset when the project has a matching `linear` connection. Set `MASTRA_LINEAR_CONNECTION_ID` or pass `integrations.linear.connectionId` when the project has multiple Linear connections.

- Added automatic discovery of MCP-backed integrations from the Mastra Platform catalog. Connected MCP providers require no checked-in provider registration: `connect()` discovers their tools through Platform, keeps provider credentials outside the application process, and preserves Platform proxy analytics. Discovered MCP tools require tool approval unless the application lists them in `autoApproveTools`. ([#23996](https://github.com/mastra-ai/mastra/pull/23996))

  ```ts
  import { connect } from '@mastra/connect';

  const tools = connect({
    projectId: process.env.MASTRA_PROJECT_ID,
    client: { accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN },
    integrations: {
      // An MCP-backed integration attached to the project; tools are discovered at runtime.
      neon: { autoApproveTools: ['neon_list_projects', 'neon_describe_project'] },
    },
  });
  ```

- Added broad Resend and incident.io tool coverage backed by Platform connections. Resend covers email operations and account resources such as domains, templates, audiences, contacts, broadcasts, and webhooks. incident.io covers incident response, alerts, on-call data, teams, users, postmortems, and catalog reads. ([#23631](https://github.com/mastra-ai/mastra/pull/23631))

  ```ts
  import { connect } from '@mastra/connect';

  const tools = connect({
    projectId: process.env.MASTRA_PROJECT_ID,
    client: { accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN },
    integrations: {
      resend: { allowTools: ['resend_send_email', 'resend_get_email'] },
      'incident-io': { allowTools: ['incident_io_list_incidents'] },
    },
  });
  ```

- Added Snowflake tools backed by Platform connections using the OAuth snowflake integration. Agents can run SQL statements (with async statement polling and cancellation) and browse warehouses, databases, schemas, tables, columns, views, stages, streams, tasks, roles, and users. The execute-statement tool runs any SQL the connection's Snowflake role permits, so scope the connected user to least privilege or restrict the toolset with allowTools. ([#24066](https://github.com/mastra-ai/mastra/pull/24066))

  ```ts
  import { connect } from '@mastra/connect';

  const tools = connect({
    projectId: process.env.MASTRA_PROJECT_ID,
    client: { accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN },
    integrations: {
      snowflake: { allowTools: ['snowflake_execute_statement', 'snowflake_list_tables'] },
    },
  });
  ```

- Add a generated Jira provider with 37 tools covering issue lifecycle (create, update, transition, link), comments, worklogs, watchers, projects, users, and metadata lookups. The tool runtime now supports the template `updateMetadata` helper by caching derived connection facts (such as the Atlassian cloud ID) in memory for the lifetime of a toolset, so tools skip repeat discovery round-trips. ([#24066](https://github.com/mastra-ai/mastra/pull/24066))

- Added built-in Clerk and WorkOS providers with 42 and 40 tools respectively for identity, organization, directory, connection, invitation, membership, and domain administration. Provider tools can now forward repeated query parameters for multi-value filters. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

- Added built-in Anthropic, Notion, OpenAI, and Supabase providers. Generated tools can now read safe connection configuration and metadata through the platform proxy, enabling providers with connection-specific API hosts. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

### Patch Changes

- Fixed OpenAI image generation tools to send base64 images to models as multimodal image content instead of JSON text, preventing generated images from consuming the text context window. Updated the generated OpenAI tools to the current API parameters. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

- Removed warnings for providers that do not have project connections. Connect now silently skips unavailable providers while continuing to report actionable connection problems. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

- Raise the `@mastra/core` peer floor to `>=1.68.0-0` to match `@mastra/mcp` 2.x, which `@mastra/connect` uses for catalog MCP discovery. ([#23876](https://github.com/mastra-ai/mastra/pull/23876))

- Validate `baseUrlOverride` on the connection-proxy client before it is forwarded as a request header. Only absolute HTTPS URLs without embedded credentials are accepted; unparseable values, non-HTTPS schemes, and userinfo-bearing URLs are rejected with `invalid_options` so a compromised connection config cannot redirect authenticated proxy traffic to an unintended origin. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

- Updated dependencies [[`81ccd7b`](https://github.com/mastra-ai/mastra/commit/81ccd7b93040952fe9c7168a2757c43a217f0a87), [`a46385d`](https://github.com/mastra-ai/mastra/commit/a46385dc1b773d1e1453627b1d62e7b6ebe93cf1), [`1e68460`](https://github.com/mastra-ai/mastra/commit/1e68460205d0061c6dbc7a7e7a50950236af774b), [`372dfed`](https://github.com/mastra-ai/mastra/commit/372dfed464ad1cbf2d42e5559f08205eea8d54a0), [`4266b67`](https://github.com/mastra-ai/mastra/commit/4266b677d33bb20651ca296f64aa91fa3b3d4e82), [`d21aa84`](https://github.com/mastra-ai/mastra/commit/d21aa84aac0dc61bbc43434af7a3b3180373a8a7), [`291a694`](https://github.com/mastra-ai/mastra/commit/291a694b3f9b7d9a17af7d10ed3c9c357bed7a6c), [`2cb5319`](https://github.com/mastra-ai/mastra/commit/2cb5319fc72ef20e7feebfa1e786ff78956aae84), [`a0fbeab`](https://github.com/mastra-ai/mastra/commit/a0fbeabf6298854bcc6d64c8b31530bedd1ea934), [`7cfa0df`](https://github.com/mastra-ai/mastra/commit/7cfa0df76759a31b54dd1a87bc95d3064f2026e9), [`b246a1b`](https://github.com/mastra-ai/mastra/commit/b246a1ba0cec1ca2781c661a6b90c777520b64c7), [`f43da93`](https://github.com/mastra-ai/mastra/commit/f43da9335acf26f9d18a1fa4abb49efe70be935e), [`291a694`](https://github.com/mastra-ai/mastra/commit/291a694b3f9b7d9a17af7d10ed3c9c357bed7a6c), [`79385bb`](https://github.com/mastra-ai/mastra/commit/79385bbd8a52ed5e5536b16190dd8b8ac1ee0840), [`bec18d0`](https://github.com/mastra-ai/mastra/commit/bec18d05e7f997ead6ada04a4dc0179c3cad8aa2), [`164e197`](https://github.com/mastra-ai/mastra/commit/164e197aa5b0973ae49a82252294f6276b2829aa), [`6ef8186`](https://github.com/mastra-ai/mastra/commit/6ef8186ade9c8ca69269deed07fd47a942ecf70d), [`f6e7562`](https://github.com/mastra-ai/mastra/commit/f6e7562b2ccfdd5d7d77a7eeea0849b6ffd2ec94), [`11560f5`](https://github.com/mastra-ai/mastra/commit/11560f54627055f5ae541a6825669778983a23c9), [`abecb67`](https://github.com/mastra-ai/mastra/commit/abecb6709643785fd87a3ff9251032a61479ccab), [`697fecc`](https://github.com/mastra-ai/mastra/commit/697feccaa4ad5df913c22e47bf16f493dd7956a8), [`2ea44c1`](https://github.com/mastra-ai/mastra/commit/2ea44c1b578d8116507160ac32c7824faa07158e), [`9fe69d6`](https://github.com/mastra-ai/mastra/commit/9fe69d6566c3e6d1e5c9f5bf5e9848b35c73e182), [`25d940a`](https://github.com/mastra-ai/mastra/commit/25d940add25504daebe65bc5cc02f268d6eba07c), [`467e0a6`](https://github.com/mastra-ai/mastra/commit/467e0a630db09a1750ce9271bddb38e46681bf04), [`13b0f30`](https://github.com/mastra-ai/mastra/commit/13b0f304533a43df7a7c486b6f37c9dca2187ecf), [`ee7187e`](https://github.com/mastra-ai/mastra/commit/ee7187e7bf66db46630f33c64e86b1ff7bb0c0b7), [`0bf287c`](https://github.com/mastra-ai/mastra/commit/0bf287c36ec14b45f5a4fdd0d279698694f592dd), [`89b8005`](https://github.com/mastra-ai/mastra/commit/89b8005902259b7c53b4079787a4798262b83192), [`b2942c0`](https://github.com/mastra-ai/mastra/commit/b2942c0f3c99dd1edba9dc8c2c17bfa55c851ae8), [`6249741`](https://github.com/mastra-ai/mastra/commit/6249741f8463bdc5a05ded2b35b143f92f33afbf), [`99fab39`](https://github.com/mastra-ai/mastra/commit/99fab399c35952ae15427ea64845d4762e9ec144), [`cd6948c`](https://github.com/mastra-ai/mastra/commit/cd6948c50aa4478d795613bdfa2d5259a7045026), [`2480359`](https://github.com/mastra-ai/mastra/commit/248035940aa048c7bcd8cfe7845915dc4734b571), [`15d3e76`](https://github.com/mastra-ai/mastra/commit/15d3e7647636c7286650ef517953c9885806c3dd), [`02f8f09`](https://github.com/mastra-ai/mastra/commit/02f8f09bc3665ed9a82ffbbc769e42e6027dc29b), [`34e4d21`](https://github.com/mastra-ai/mastra/commit/34e4d21e62c61e11e52aa7d6c39748b1120fbb93), [`8702f39`](https://github.com/mastra-ai/mastra/commit/8702f39331322ef0296fd3d68c0bd0997079faaa), [`d7f0579`](https://github.com/mastra-ai/mastra/commit/d7f0579a0445469430b9eadbf9c28ed3fa009839), [`5014bf6`](https://github.com/mastra-ai/mastra/commit/5014bf6a52f04304c30b4e572df4052085e3ac02), [`096825c`](https://github.com/mastra-ai/mastra/commit/096825c0cc37de5f465ecdc6617d642b8c898a78), [`d65d4d4`](https://github.com/mastra-ai/mastra/commit/d65d4d40a24a482d5b0ee83d9bab6042702ca1be), [`e6072cb`](https://github.com/mastra-ai/mastra/commit/e6072cbbd3482e37027e53e4d62da7aad6a36c41), [`c016c9b`](https://github.com/mastra-ai/mastra/commit/c016c9bd051612714e662588e5928b72bd6a6ac6), [`644ac13`](https://github.com/mastra-ai/mastra/commit/644ac131110a9f24a8d92b62dd3777384211a2e7), [`9cfb572`](https://github.com/mastra-ai/mastra/commit/9cfb5720d30af5421c021ab2cf8edd7a517b0442), [`b483910`](https://github.com/mastra-ai/mastra/commit/b48391034dee9a19396c1b3ec084ecf20faf550e), [`3c86726`](https://github.com/mastra-ai/mastra/commit/3c867260be59d3cd8337bc0af9a76bac517fe16f), [`6fd532a`](https://github.com/mastra-ai/mastra/commit/6fd532a2462858637a5f0b38096e9ab105bc146f), [`fec1259`](https://github.com/mastra-ai/mastra/commit/fec125946766805f3122be391272415691de6408), [`285b25a`](https://github.com/mastra-ai/mastra/commit/285b25aa9bb7cc3184991ad01f1acd4895fba076), [`33a46bd`](https://github.com/mastra-ai/mastra/commit/33a46bd43a5945b052e00341d1eecdcd78327d6e), [`4fb5ae9`](https://github.com/mastra-ai/mastra/commit/4fb5ae9e2cba9b14ba6c5cef0894e49bccf6f607), [`0a989ab`](https://github.com/mastra-ai/mastra/commit/0a989abf37c409040ee2ce9a9ccfcfb5a700508e), [`d4795a4`](https://github.com/mastra-ai/mastra/commit/d4795a42067605d2bbec10ad0b3dcc45acf02147), [`164e197`](https://github.com/mastra-ai/mastra/commit/164e197aa5b0973ae49a82252294f6276b2829aa), [`b87aa0d`](https://github.com/mastra-ai/mastra/commit/b87aa0dc38055558950024f750532ddae6ccf40c), [`ed24c7f`](https://github.com/mastra-ai/mastra/commit/ed24c7f654bb193a0c503469f4f19dda9d687ecb), [`babda00`](https://github.com/mastra-ai/mastra/commit/babda005397d2780aa21be0a7670688b704bdb2f), [`0894a0e`](https://github.com/mastra-ai/mastra/commit/0894a0e6ede48058b547aab5bb8a2a3d71c3878a), [`aa38e6f`](https://github.com/mastra-ai/mastra/commit/aa38e6f424a0eae0e43a5c2ae0b387e404f5e6a6), [`8d9eadb`](https://github.com/mastra-ai/mastra/commit/8d9eadb59ccbcae054600128aa15d95ea4d1141a), [`2476423`](https://github.com/mastra-ai/mastra/commit/24764233246dc85d7bcba8f8bb610110449a54d6), [`5085475`](https://github.com/mastra-ai/mastra/commit/5085475c0da226e618eb3ee2676d347788c3fb00), [`fa4c366`](https://github.com/mastra-ai/mastra/commit/fa4c3664c5446ae13d991204275883b2d7f00690), [`8d808d8`](https://github.com/mastra-ai/mastra/commit/8d808d8452b8acd5eda4f8cfe014331a8c0f1e92), [`164e197`](https://github.com/mastra-ai/mastra/commit/164e197aa5b0973ae49a82252294f6276b2829aa), [`e581e66`](https://github.com/mastra-ai/mastra/commit/e581e66e14bb1b2863698aecca7324fbf1ec4ff5), [`34fd538`](https://github.com/mastra-ai/mastra/commit/34fd538060402e414bdf65af9f469e7bff60be1e), [`1670091`](https://github.com/mastra-ai/mastra/commit/16700919c35dadb9737dc7fe7e5feb67cc209494), [`53519a2`](https://github.com/mastra-ai/mastra/commit/53519a29ce0063712786b74973ae2dbe97a433a7), [`a3f8f05`](https://github.com/mastra-ai/mastra/commit/a3f8f05ecb60c52056c590325e3821ecfc85afe3), [`58c88c4`](https://github.com/mastra-ai/mastra/commit/58c88c4e58504176ccb06d52df9440105aca788d), [`f43da93`](https://github.com/mastra-ai/mastra/commit/f43da9335acf26f9d18a1fa4abb49efe70be935e), [`13b0f30`](https://github.com/mastra-ai/mastra/commit/13b0f304533a43df7a7c486b6f37c9dca2187ecf), [`d39b43b`](https://github.com/mastra-ai/mastra/commit/d39b43beada08e69a962a47b58d743384722cd1f), [`b8e3ee5`](https://github.com/mastra-ai/mastra/commit/b8e3ee5da5cbc46b182ca75214acda667bac5205), [`02f8f09`](https://github.com/mastra-ai/mastra/commit/02f8f09bc3665ed9a82ffbbc769e42e6027dc29b), [`9cd9b4e`](https://github.com/mastra-ai/mastra/commit/9cd9b4eca69a3db0a0c415d0dcedf266cc7d5ec6), [`bdab4a8`](https://github.com/mastra-ai/mastra/commit/bdab4a889808d502f398a8086af3b50cc3bfbcd5), [`fc1e4f2`](https://github.com/mastra-ai/mastra/commit/fc1e4f2d4e0c1caa9d29de02f7be6a7d69ee2ea2), [`fa08939`](https://github.com/mastra-ai/mastra/commit/fa08939df788c81feb3f0afe70e10a3c40072f93), [`53cdd63`](https://github.com/mastra-ai/mastra/commit/53cdd6368b12aea743f95118a49fc6b93985fd20), [`3589cde`](https://github.com/mastra-ai/mastra/commit/3589cde4ea8dd210df6b9a2355a3e568210965fc), [`d777788`](https://github.com/mastra-ai/mastra/commit/d7777889d72b4f37a3d50b830f8208c736ee0e7a), [`5085475`](https://github.com/mastra-ai/mastra/commit/5085475c0da226e618eb3ee2676d347788c3fb00), [`5968b71`](https://github.com/mastra-ai/mastra/commit/5968b718044f8dd21bab6ce4ae7da3590729842b), [`76c7d98`](https://github.com/mastra-ai/mastra/commit/76c7d989f691510d7bfc016723cc78d7e08ac108), [`dafabf2`](https://github.com/mastra-ai/mastra/commit/dafabf22e4f4b0aabecb09839de5abe54e03151a), [`150a670`](https://github.com/mastra-ai/mastra/commit/150a67086539eea91cac3550fc068e6ac5c7e79b), [`f8683b3`](https://github.com/mastra-ai/mastra/commit/f8683b3f45fcc1b92cebe74991b94653a1fafab2), [`9fe69d6`](https://github.com/mastra-ai/mastra/commit/9fe69d6566c3e6d1e5c9f5bf5e9848b35c73e182), [`73ab51d`](https://github.com/mastra-ai/mastra/commit/73ab51dbb3d29413cae0a5bf5875cfa0382a589a), [`783e48a`](https://github.com/mastra-ai/mastra/commit/783e48aba82489a085230f6b8539a9fb338c326b), [`aee580d`](https://github.com/mastra-ai/mastra/commit/aee580d98976560e68e401c36790ce0cc6443aad), [`b26e528`](https://github.com/mastra-ai/mastra/commit/b26e5288891641044a3c26a498c06259985fed10), [`61f953a`](https://github.com/mastra-ai/mastra/commit/61f953a79736ac0d8a9650f0561c6dab1b097c8e), [`56680bf`](https://github.com/mastra-ai/mastra/commit/56680bfff71e7cdad71721b424b160bdd5de6e02), [`93a3425`](https://github.com/mastra-ai/mastra/commit/93a342569d592d0449eee7b4b4f7555dc001081b), [`32edb03`](https://github.com/mastra-ai/mastra/commit/32edb0371b8d884bee66897f236e852a959ae07a), [`7c73bac`](https://github.com/mastra-ai/mastra/commit/7c73baccc8336a4fb0db92614bf778bae5459e24), [`b130872`](https://github.com/mastra-ai/mastra/commit/b130872508e95f17894c2ed4932d4952db0a2d3c), [`a2c9876`](https://github.com/mastra-ai/mastra/commit/a2c9876f0d76a3b50ea28e6bab71de0ff4bd78a8), [`1853f3d`](https://github.com/mastra-ai/mastra/commit/1853f3d9331e3131930581556df781cca85f2d2d), [`b2f412a`](https://github.com/mastra-ai/mastra/commit/b2f412ae77fa5379471d103ebcc1ba69b22dd353), [`bc12e6c`](https://github.com/mastra-ai/mastra/commit/bc12e6cd9cc74fb078b006ed5d14429e2101cbb2), [`fdb59c6`](https://github.com/mastra-ai/mastra/commit/fdb59c6a4c3d9aea19159886aac8d80602763f04), [`07a81c8`](https://github.com/mastra-ai/mastra/commit/07a81c8be0cbdb5413ffa5c289d32765d80f4ea4), [`07ff1b8`](https://github.com/mastra-ai/mastra/commit/07ff1b8eafbd9c7786ef77decc6be3b63497cfd9), [`c6999e2`](https://github.com/mastra-ai/mastra/commit/c6999e2b4ab805301e66723ca8ba9fe30faa82ca), [`0ca5d6d`](https://github.com/mastra-ai/mastra/commit/0ca5d6d58a24e73a364451660a5a8696883eba45)]:
  - @mastra/core@1.68.0
  - @mastra/mcp@2.0.0

## 0.2.0-alpha.2

### Patch Changes

- Raise the `@mastra/core` peer floor to `>=1.68.0-0` to match `@mastra/mcp` 2.x, which `@mastra/connect` uses for catalog MCP discovery. ([#23876](https://github.com/mastra-ai/mastra/pull/23876))

- Updated dependencies [[`6ef8186`](https://github.com/mastra-ai/mastra/commit/6ef8186ade9c8ca69269deed07fd47a942ecf70d), [`2ea44c1`](https://github.com/mastra-ai/mastra/commit/2ea44c1b578d8116507160ac32c7824faa07158e), [`34e4d21`](https://github.com/mastra-ai/mastra/commit/34e4d21e62c61e11e52aa7d6c39748b1120fbb93), [`8702f39`](https://github.com/mastra-ai/mastra/commit/8702f39331322ef0296fd3d68c0bd0997079faaa), [`e6072cb`](https://github.com/mastra-ai/mastra/commit/e6072cbbd3482e37027e53e4d62da7aad6a36c41), [`8d808d8`](https://github.com/mastra-ai/mastra/commit/8d808d8452b8acd5eda4f8cfe014331a8c0f1e92)]:
  - @mastra/core@1.68.0-alpha.6
  - @mastra/mcp@2.0.0-alpha.4

## 0.2.0-alpha.1

### Minor Changes

- Added Snowflake tools backed by Platform connections using the OAuth snowflake integration. Agents can run SQL statements (with async statement polling and cancellation) and browse warehouses, databases, schemas, tables, columns, views, stages, streams, tasks, roles, and users. The execute-statement tool runs any SQL the connection's Snowflake role permits, so scope the connected user to least privilege or restrict the toolset with allowTools. ([#24066](https://github.com/mastra-ai/mastra/pull/24066))

  ```ts
  import { connect } from '@mastra/connect';

  const tools = connect({
    projectId: process.env.MASTRA_PROJECT_ID,
    client: { accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN },
    integrations: {
      snowflake: { allowTools: ['snowflake_execute_statement', 'snowflake_list_tables'] },
    },
  });
  ```

- Add a generated Jira provider with 37 tools covering issue lifecycle (create, update, transition, link), comments, worklogs, watchers, projects, users, and metadata lookups. The tool runtime now supports the template `updateMetadata` helper by caching derived connection facts (such as the Atlassian cloud ID) in memory for the lifetime of a toolset, so tools skip repeat discovery round-trips. ([#24066](https://github.com/mastra-ai/mastra/pull/24066))

### Patch Changes

- Updated dependencies [[`b246a1b`](https://github.com/mastra-ai/mastra/commit/b246a1ba0cec1ca2781c661a6b90c777520b64c7), [`13b0f30`](https://github.com/mastra-ai/mastra/commit/13b0f304533a43df7a7c486b6f37c9dca2187ecf), [`b2942c0`](https://github.com/mastra-ai/mastra/commit/b2942c0f3c99dd1edba9dc8c2c17bfa55c851ae8), [`99fab39`](https://github.com/mastra-ai/mastra/commit/99fab399c35952ae15427ea64845d4762e9ec144), [`d65d4d4`](https://github.com/mastra-ai/mastra/commit/d65d4d40a24a482d5b0ee83d9bab6042702ca1be), [`4fb5ae9`](https://github.com/mastra-ai/mastra/commit/4fb5ae9e2cba9b14ba6c5cef0894e49bccf6f607), [`e581e66`](https://github.com/mastra-ai/mastra/commit/e581e66e14bb1b2863698aecca7324fbf1ec4ff5), [`a3f8f05`](https://github.com/mastra-ai/mastra/commit/a3f8f05ecb60c52056c590325e3821ecfc85afe3), [`13b0f30`](https://github.com/mastra-ai/mastra/commit/13b0f304533a43df7a7c486b6f37c9dca2187ecf), [`9cd9b4e`](https://github.com/mastra-ai/mastra/commit/9cd9b4eca69a3db0a0c415d0dcedf266cc7d5ec6), [`3589cde`](https://github.com/mastra-ai/mastra/commit/3589cde4ea8dd210df6b9a2355a3e568210965fc), [`783e48a`](https://github.com/mastra-ai/mastra/commit/783e48aba82489a085230f6b8539a9fb338c326b), [`07a81c8`](https://github.com/mastra-ai/mastra/commit/07a81c8be0cbdb5413ffa5c289d32765d80f4ea4), [`07ff1b8`](https://github.com/mastra-ai/mastra/commit/07ff1b8eafbd9c7786ef77decc6be3b63497cfd9), [`0ca5d6d`](https://github.com/mastra-ai/mastra/commit/0ca5d6d58a24e73a364451660a5a8696883eba45)]:
  - @mastra/core@1.68.0-alpha.3

## 0.2.0-alpha.0

### Minor Changes

- Added the generated Linear provider with 46 tools for issues, projects, cycles, teams, users, workflow states, comments, attachments, relations, and labels. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

  `connect()` now automatically exposes the Linear toolset when the project has a matching `linear` connection. Set `MASTRA_LINEAR_CONNECTION_ID` or pass `integrations.linear.connectionId` when the project has multiple Linear connections.

- Added automatic discovery of MCP-backed integrations from the Mastra Platform catalog. Connected MCP providers require no checked-in provider registration: `connect()` discovers their tools through Platform, keeps provider credentials outside the application process, and preserves Platform proxy analytics. Discovered MCP tools require tool approval unless the application lists them in `autoApproveTools`. ([#23996](https://github.com/mastra-ai/mastra/pull/23996))

  ```ts
  import { connect } from '@mastra/connect';

  const tools = connect({
    projectId: process.env.MASTRA_PROJECT_ID,
    client: { accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN },
    integrations: {
      // An MCP-backed integration attached to the project; tools are discovered at runtime.
      neon: { autoApproveTools: ['neon_list_projects', 'neon_describe_project'] },
    },
  });
  ```

- Added broad Resend and incident.io tool coverage backed by Platform connections. Resend covers email operations and account resources such as domains, templates, audiences, contacts, broadcasts, and webhooks. incident.io covers incident response, alerts, on-call data, teams, users, postmortems, and catalog reads. ([#23631](https://github.com/mastra-ai/mastra/pull/23631))

  ```ts
  import { connect } from '@mastra/connect';

  const tools = connect({
    projectId: process.env.MASTRA_PROJECT_ID,
    client: { accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN },
    integrations: {
      resend: { allowTools: ['resend_send_email', 'resend_get_email'] },
      'incident-io': { allowTools: ['incident_io_list_incidents'] },
    },
  });
  ```

- Added built-in Clerk and WorkOS providers with 42 and 40 tools respectively for identity, organization, directory, connection, invitation, membership, and domain administration. Provider tools can now forward repeated query parameters for multi-value filters. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

- Added built-in Anthropic, Notion, OpenAI, and Supabase providers. Generated tools can now read safe connection configuration and metadata through the platform proxy, enabling providers with connection-specific API hosts. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

### Patch Changes

- Fixed OpenAI image generation tools to send base64 images to models as multimodal image content instead of JSON text, preventing generated images from consuming the text context window. Updated the generated OpenAI tools to the current API parameters. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

- Removed warnings for providers that do not have project connections. Connect now silently skips unavailable providers while continuing to report actionable connection problems. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

- Validate `baseUrlOverride` on the connection-proxy client before it is forwarded as a request header. Only absolute HTTPS URLs without embedded credentials are accepted; unparseable values, non-HTTPS schemes, and userinfo-bearing URLs are rejected with `invalid_options` so a compromised connection config cannot redirect authenticated proxy traffic to an unintended origin. ([#23527](https://github.com/mastra-ai/mastra/pull/23527))

- Updated dependencies [[`81ccd7b`](https://github.com/mastra-ai/mastra/commit/81ccd7b93040952fe9c7168a2757c43a217f0a87), [`a46385d`](https://github.com/mastra-ai/mastra/commit/a46385dc1b773d1e1453627b1d62e7b6ebe93cf1), [`164e197`](https://github.com/mastra-ai/mastra/commit/164e197aa5b0973ae49a82252294f6276b2829aa), [`25d940a`](https://github.com/mastra-ai/mastra/commit/25d940add25504daebe65bc5cc02f268d6eba07c), [`d7f0579`](https://github.com/mastra-ai/mastra/commit/d7f0579a0445469430b9eadbf9c28ed3fa009839), [`b483910`](https://github.com/mastra-ai/mastra/commit/b48391034dee9a19396c1b3ec084ecf20faf550e), [`164e197`](https://github.com/mastra-ai/mastra/commit/164e197aa5b0973ae49a82252294f6276b2829aa), [`fa4c366`](https://github.com/mastra-ai/mastra/commit/fa4c3664c5446ae13d991204275883b2d7f00690), [`164e197`](https://github.com/mastra-ai/mastra/commit/164e197aa5b0973ae49a82252294f6276b2829aa), [`1670091`](https://github.com/mastra-ai/mastra/commit/16700919c35dadb9737dc7fe7e5feb67cc209494), [`b8e3ee5`](https://github.com/mastra-ai/mastra/commit/b8e3ee5da5cbc46b182ca75214acda667bac5205), [`d777788`](https://github.com/mastra-ai/mastra/commit/d7777889d72b4f37a3d50b830f8208c736ee0e7a), [`56680bf`](https://github.com/mastra-ai/mastra/commit/56680bfff71e7cdad71721b424b160bdd5de6e02), [`93a3425`](https://github.com/mastra-ai/mastra/commit/93a342569d592d0449eee7b4b4f7555dc001081b), [`b130872`](https://github.com/mastra-ai/mastra/commit/b130872508e95f17894c2ed4932d4952db0a2d3c), [`1853f3d`](https://github.com/mastra-ai/mastra/commit/1853f3d9331e3131930581556df781cca85f2d2d), [`fdb59c6`](https://github.com/mastra-ai/mastra/commit/fdb59c6a4c3d9aea19159886aac8d80602763f04)]:
  - @mastra/core@1.68.0-alpha.1
  - @mastra/mcp@1.18.1-alpha.0

## 0.1.0

### Minor Changes

- Added `@mastra/connect`, a new package that turns Mastra platform integration connections into agent tools without exposing provider credentials to your app. Tools execute through the platform connection proxy, which injects credentials and refreshes tokens. ([#23087](https://github.com/mastra-ai/mastra/pull/23087))

  **Use every shipped provider connected to a project**

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { connect } from '@mastra/connect';

  const agent = new Agent({
    name: 'ops',
    instructions: 'You manage our workspaces.',
    model: 'openai/gpt-5-mini',
    tools: connect(),
  });
  ```

  `connect()` returns a live resolver compatible with an agent's dynamic `tools` argument. This release establishes the connection runtime and provider-generation pipeline; generated provider modules are shipped separately, and the resolver returns an empty tool record until the installed package includes one. Once providers are present, it discovers matching project connections, merges their tools into one flat record, and refreshes its cached snapshot without requiring a server restart. Its resolver type remains compatible across linked or locally built packages that resolve a different `@mastra/core` installation.

  Use the `integrations` option to allowlist providers, restrict tool names, or select a connection when a project has more than one. Per-provider resolution failures, including ambiguous connections and connections that need reauthentication, are warned and skipped so one provider doesn't disable the other tools. Call `invalidate()` or `refresh()` to control the resolver cache manually.

  **Fetch a raw credential for custom interactions**

  ```ts
  import { credential } from '@mastra/connect';

  const credentialValue = await credential('c_yourconnectionid');
  ```

  Use `credential()` when a provider SDK requires direct credentials instead of the platform proxy.

### Patch Changes

- Updated dependencies [[`d9ef543`](https://github.com/mastra-ai/mastra/commit/d9ef54303b7f050f4e364701c3821fc61e7002f2), [`b96744d`](https://github.com/mastra-ai/mastra/commit/b96744daad8c6e181f03fdf38c732206ded428a2), [`ad5ac69`](https://github.com/mastra-ai/mastra/commit/ad5ac69bcd037bfb85c3399d8b39d9364931ad1b), [`e86be03`](https://github.com/mastra-ai/mastra/commit/e86be034c017fca7deae7d1ebb34d36413928cb8), [`492c0ae`](https://github.com/mastra-ai/mastra/commit/492c0aedcee3fde9555111a660b6c975c160a0db), [`0f4d9cf`](https://github.com/mastra-ai/mastra/commit/0f4d9cf79b49b6dc6a484a0b2d1cf381eb2343a6), [`50e2658`](https://github.com/mastra-ai/mastra/commit/50e2658cdcdc55a14abde08610a8e2b12fdf67a4), [`a0aa698`](https://github.com/mastra-ai/mastra/commit/a0aa698427db9730e39f0c9956d21b97307ab313), [`8510a6d`](https://github.com/mastra-ai/mastra/commit/8510a6d38b9d211af7d94b7860ab182ce55c39d1), [`ddbd352`](https://github.com/mastra-ai/mastra/commit/ddbd3527654a058ed413ae164a1246003dcc9030), [`5eba942`](https://github.com/mastra-ai/mastra/commit/5eba9420330b3f116810891ae14888f7f256cd4f), [`4112ecd`](https://github.com/mastra-ai/mastra/commit/4112ecdec76827384d3a7ab4e8db3ccf90ae7ed1), [`37065ad`](https://github.com/mastra-ai/mastra/commit/37065ad6cd3f74afd16417e8d4e0839c13beca40), [`648dd4f`](https://github.com/mastra-ai/mastra/commit/648dd4f4c4cd330013c0a98f50ffac77fe2ad632), [`2990bcc`](https://github.com/mastra-ai/mastra/commit/2990bccd1c648c8f8614da97fbb459819871f5bc), [`617c1b3`](https://github.com/mastra-ai/mastra/commit/617c1b30e7e794bbb77feaced1848fde291fc240), [`1ce03b9`](https://github.com/mastra-ai/mastra/commit/1ce03b9c04c633e815bc21cb78c29f7f19851fb2), [`c3d00db`](https://github.com/mastra-ai/mastra/commit/c3d00db279a95c7dcba0f767704a2bb6544b7b29), [`df14b5d`](https://github.com/mastra-ai/mastra/commit/df14b5d12374137db86f92061f8714b28473672e), [`fff3361`](https://github.com/mastra-ai/mastra/commit/fff33614a3376676797cb9b5a5c5b090b026fa0e), [`422e798`](https://github.com/mastra-ai/mastra/commit/422e798ab1a4b14302c5b49fed2f6c818a82706e), [`3fc8c2d`](https://github.com/mastra-ai/mastra/commit/3fc8c2d35f724c3648150b29e50cf61a9360b274), [`ddb3639`](https://github.com/mastra-ai/mastra/commit/ddb3639e3de41f3fe33f68f81c2e5850ff1280b6), [`4b3f587`](https://github.com/mastra-ai/mastra/commit/4b3f587ceabb3f3697c4c1ad4fb154d58002ef7c), [`47868b2`](https://github.com/mastra-ai/mastra/commit/47868b2dde360b038d829c9f88e15061acf3efb5), [`44c20c9`](https://github.com/mastra-ai/mastra/commit/44c20c9a40ba5ef153e1d5d0c413b825e1de42d7), [`502ca89`](https://github.com/mastra-ai/mastra/commit/502ca8904848e77d44622669f2728171d36ad6ca), [`953be88`](https://github.com/mastra-ai/mastra/commit/953be88befd9cdb789b4cfc16680121c663a631b), [`b95aabb`](https://github.com/mastra-ai/mastra/commit/b95aabba261a39b73430d95f3ed051634117d517), [`055057c`](https://github.com/mastra-ai/mastra/commit/055057ca2102e35008fe30871f7c8f422ae25ec2), [`7290151`](https://github.com/mastra-ai/mastra/commit/7290151bdb3bfe518653b0a66a19d6790925e4a0), [`2990bcc`](https://github.com/mastra-ai/mastra/commit/2990bccd1c648c8f8614da97fbb459819871f5bc), [`9bc7895`](https://github.com/mastra-ai/mastra/commit/9bc789591ad683f304c63bd01e554fbba2df9cf6), [`ffe16f1`](https://github.com/mastra-ai/mastra/commit/ffe16f17447449b7155f1f15992e3c9e5f6511ac), [`f466753`](https://github.com/mastra-ai/mastra/commit/f4667539a0c41ae4aa08a4ed380f374687db2592), [`04c11b3`](https://github.com/mastra-ai/mastra/commit/04c11b3cd698fa37af8fad466dc2bf6fa0d5494d), [`967ab17`](https://github.com/mastra-ai/mastra/commit/967ab179c9814e734af9c3395ff8ef795acbe06c), [`ad5ac69`](https://github.com/mastra-ai/mastra/commit/ad5ac69bcd037bfb85c3399d8b39d9364931ad1b), [`6d20620`](https://github.com/mastra-ai/mastra/commit/6d206205f781cfa2598c2a55123a336909e039b4), [`47868b2`](https://github.com/mastra-ai/mastra/commit/47868b2dde360b038d829c9f88e15061acf3efb5), [`fde3ca5`](https://github.com/mastra-ai/mastra/commit/fde3ca590f7d854ff33354eff4261b907bdacde4), [`3a1d253`](https://github.com/mastra-ai/mastra/commit/3a1d2537ad28754a164aedbf0dd94be224ccb0c3), [`0775cde`](https://github.com/mastra-ai/mastra/commit/0775cdee12b6ad2ad6b5c97874e6248db720224c), [`e3c3e5e`](https://github.com/mastra-ai/mastra/commit/e3c3e5e3e354e88207aa9747f9f0cd3352cea972), [`6902f94`](https://github.com/mastra-ai/mastra/commit/6902f940f1879955a90faa0a0ac871667b59d428), [`d55aa61`](https://github.com/mastra-ai/mastra/commit/d55aa616b3e88015c3b74342c75bd510c7e764df), [`7148bf5`](https://github.com/mastra-ai/mastra/commit/7148bf55b147e3fae90b3ba0c9517adb0af5f2a4), [`e83dfad`](https://github.com/mastra-ai/mastra/commit/e83dfade569ee5aea688de9f2bb8bf8db0a653a7), [`44057ea`](https://github.com/mastra-ai/mastra/commit/44057eac6fd048100574bf71c6dc095f769a6d63), [`d581249`](https://github.com/mastra-ai/mastra/commit/d581249a5bf97d32d73e0f1f30cd50ff108e2d67), [`2289456`](https://github.com/mastra-ai/mastra/commit/228945659b2003633e0ebb33e7e34cc2f6efbded), [`6bb122c`](https://github.com/mastra-ai/mastra/commit/6bb122c5147b612c0fe7f173f940933066c4cfcc), [`2c501bc`](https://github.com/mastra-ai/mastra/commit/2c501bc8f661b27a06842f1312221efa6125e580), [`990b47f`](https://github.com/mastra-ai/mastra/commit/990b47fa7370753967ea7ce83100a522f79ab328), [`90846f2`](https://github.com/mastra-ai/mastra/commit/90846f2bfd890de159ab7c3d4fcf8a71c6fb7125), [`6bdb944`](https://github.com/mastra-ai/mastra/commit/6bdb944acb3f39bccad59ee140d7614420948f6b), [`d1b070c`](https://github.com/mastra-ai/mastra/commit/d1b070cd77a944e6bb2e5848052b1e8275be88a2), [`7f6d101`](https://github.com/mastra-ai/mastra/commit/7f6d101044eefc0d776a555b45dbea1c0d5224c4), [`4573c23`](https://github.com/mastra-ai/mastra/commit/4573c231c108e7d796eab12b8e9b2094f8cc4d47), [`a54766a`](https://github.com/mastra-ai/mastra/commit/a54766a10381295583144847b856d18e8f924d30), [`1bd31e7`](https://github.com/mastra-ai/mastra/commit/1bd31e7fd49e6de56e6e9a157a6b452cbbd86983), [`a4381a2`](https://github.com/mastra-ai/mastra/commit/a4381a2b36cdb81c4e33c435cd882921edfc146c), [`ff45065`](https://github.com/mastra-ai/mastra/commit/ff45065d42132075c4efb064d96169c4eadbab58), [`e872dd6`](https://github.com/mastra-ai/mastra/commit/e872dd6619f3a5a46f1158b190b02f607b74d191)]:
  - @mastra/core@1.67.0

## 0.1.0-alpha.0

### Minor Changes

- Added `@mastra/connect`, a new package that turns Mastra platform integration connections into agent tools without exposing provider credentials to your app. Tools execute through the platform connection proxy, which injects credentials and refreshes tokens. ([#23087](https://github.com/mastra-ai/mastra/pull/23087))

  **Use every shipped provider connected to a project**

  ```ts
  import { Agent } from '@mastra/core/agent';
  import { connect } from '@mastra/connect';

  const agent = new Agent({
    name: 'ops',
    instructions: 'You manage our workspaces.',
    model: 'openai/gpt-5-mini',
    tools: connect(),
  });
  ```

  `connect()` returns a live resolver compatible with an agent's dynamic `tools` argument. This release establishes the connection runtime and provider-generation pipeline; generated provider modules are shipped separately, and the resolver returns an empty tool record until the installed package includes one. Once providers are present, it discovers matching project connections, merges their tools into one flat record, and refreshes its cached snapshot without requiring a server restart. Its resolver type remains compatible across linked or locally built packages that resolve a different `@mastra/core` installation.

  Use the `integrations` option to allowlist providers, restrict tool names, or select a connection when a project has more than one. Per-provider resolution failures, including ambiguous connections and connections that need reauthentication, are warned and skipped so one provider doesn't disable the other tools. Call `invalidate()` or `refresh()` to control the resolver cache manually.

  **Fetch a raw credential for custom interactions**

  ```ts
  import { credential } from '@mastra/connect';

  const credentialValue = await credential('c_yourconnectionid');
  ```

  Use `credential()` when a provider SDK requires direct credentials instead of the platform proxy.

### Patch Changes

- Updated dependencies [[`0f4d9cf`](https://github.com/mastra-ai/mastra/commit/0f4d9cf79b49b6dc6a484a0b2d1cf381eb2343a6), [`50e2658`](https://github.com/mastra-ai/mastra/commit/50e2658cdcdc55a14abde08610a8e2b12fdf67a4), [`8510a6d`](https://github.com/mastra-ai/mastra/commit/8510a6d38b9d211af7d94b7860ab182ce55c39d1), [`5eba942`](https://github.com/mastra-ai/mastra/commit/5eba9420330b3f116810891ae14888f7f256cd4f), [`648dd4f`](https://github.com/mastra-ai/mastra/commit/648dd4f4c4cd330013c0a98f50ffac77fe2ad632), [`3fc8c2d`](https://github.com/mastra-ai/mastra/commit/3fc8c2d35f724c3648150b29e50cf61a9360b274), [`ddb3639`](https://github.com/mastra-ai/mastra/commit/ddb3639e3de41f3fe33f68f81c2e5850ff1280b6), [`502ca89`](https://github.com/mastra-ai/mastra/commit/502ca8904848e77d44622669f2728171d36ad6ca), [`953be88`](https://github.com/mastra-ai/mastra/commit/953be88befd9cdb789b4cfc16680121c663a631b), [`6d20620`](https://github.com/mastra-ai/mastra/commit/6d206205f781cfa2598c2a55123a336909e039b4), [`d55aa61`](https://github.com/mastra-ai/mastra/commit/d55aa616b3e88015c3b74342c75bd510c7e764df), [`4573c23`](https://github.com/mastra-ai/mastra/commit/4573c231c108e7d796eab12b8e9b2094f8cc4d47)]:
  - @mastra/core@1.67.0-alpha.5
