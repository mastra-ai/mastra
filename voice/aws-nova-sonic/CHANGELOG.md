# @mastra/voice-aws-nova-sonic

## 0.2.8

### Patch Changes

- dependencies updates: ([#29496](https://github.com/mastra-ai/mastra/pull/29496))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1189.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1189.0) (from `^3.1156.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.102` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.102) (from `^3.972.88`, in `dependencies`)

## 0.2.8-alpha.0

### Patch Changes

- dependencies updates: ([#29496](https://github.com/mastra-ai/mastra/pull/29496))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1189.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1189.0) (from `^3.1156.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.102` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.102) (from `^3.972.88`, in `dependencies`)

## 0.2.7

### Patch Changes

- Stopped publishing JavaScript source maps (`.js.map` and `.cjs.map` files) and their `//# sourceMappingURL=` comments. They made up more than half of the installed size of some packages and pointed at `src/*.ts` files that are not included in the package. ([#31176](https://github.com/mastra-ai/mastra/pull/31176))

- Stopped publishing TypeScript declaration map files (`.d.ts.map`). They pointed at source files that are not included in the package, so they could not be used after install. Installs are smaller (about 1,050 fewer files and 2 MB less for `@mastra/core`), and go to definition and type checking work exactly as before. ([#31173](https://github.com/mastra-ai/mastra/pull/31173))

## 0.2.7-alpha.0

### Patch Changes

- Stopped publishing JavaScript source maps (`.js.map` and `.cjs.map` files) and their `//# sourceMappingURL=` comments. They made up more than half of the installed size of some packages and pointed at `src/*.ts` files that are not included in the package. ([#31176](https://github.com/mastra-ai/mastra/pull/31176))

- Stopped publishing TypeScript declaration map files (`.d.ts.map`). They pointed at source files that are not included in the package, so they could not be used after install. Installs are smaller (about 1,050 fewer files and 2 MB less for `@mastra/core`), and go to definition and type checking work exactly as before. ([#31173](https://github.com/mastra-ai/mastra/pull/31173))

## 0.2.6

### Patch Changes

- dependencies updates: ([#28417](https://github.com/mastra-ai/mastra/pull/28417))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1156.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1156.0) (from `^3.1095.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.88` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.88) (from `^3.972.72`, in `dependencies`)
  - Updated dependency [`@smithy/node-http-handler@^4.12.1` ↗︎](https://www.npmjs.com/package/@smithy/node-http-handler/v/4.12.1) (from `^4.0.0`, in `dependencies`)
  - Updated dependency [`@smithy/types@^4.19.0` ↗︎](https://www.npmjs.com/package/@smithy/types/v/4.19.0) (from `^4.0.0`, in `dependencies`)
  - Updated dependency [`@types/node@22.19.15` ↗︎](https://www.npmjs.com/package/@types/node/v/22.19.15) (from `22.20.5`, in `devDependencies`)

## 0.2.6-alpha.0

### Patch Changes

- dependencies updates: ([#28417](https://github.com/mastra-ai/mastra/pull/28417))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1156.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1156.0) (from `^3.1095.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.88` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.88) (from `^3.972.72`, in `dependencies`)
  - Updated dependency [`@smithy/node-http-handler@^4.12.1` ↗︎](https://www.npmjs.com/package/@smithy/node-http-handler/v/4.12.1) (from `^4.0.0`, in `dependencies`)
  - Updated dependency [`@smithy/types@^4.19.0` ↗︎](https://www.npmjs.com/package/@smithy/types/v/4.19.0) (from `^4.0.0`, in `dependencies`)
  - Updated dependency [`@types/node@22.19.15` ↗︎](https://www.npmjs.com/package/@types/node/v/22.19.15) (from `22.20.5`, in `devDependencies`)

## 0.2.5

### Patch Changes

- Bump for npm ([#27221](https://github.com/mastra-ai/mastra/pull/27221))

## 0.2.5-alpha.0

### Patch Changes

- Bump for npm ([#27221](https://github.com/mastra-ai/mastra/pull/27221))

## 0.2.4

### Patch Changes

- Transcripts that contain the word "interrupted" are no longer swallowed as a barge-in. Only Nova Sonic's JSON `{ "interrupted": true }` marker emits `interrupt`; ordinary text now emits `writing` as usual. Fixes [#26504](https://github.com/mastra-ai/mastra/issues/26504). ([#26623](https://github.com/mastra-ai/mastra/pull/26623))

## 0.2.4-alpha.0

### Patch Changes

- Transcripts that contain the word "interrupted" are no longer swallowed as a barge-in. Only Nova Sonic's JSON `{ "interrupted": true }` marker emits `interrupt`; ordinary text now emits `writing` as usual. Fixes [#26504](https://github.com/mastra-ai/mastra/issues/26504). ([#26623](https://github.com/mastra-ai/mastra/pull/26623))

## 0.2.3

### Patch Changes

- Generate workspace, integration, channel, and voice identifiers with Web Crypto without changing synchronous APIs. ([#25462](https://github.com/mastra-ai/mastra/pull/25462))

## 0.2.3-alpha.0

### Patch Changes

- Generate workspace, integration, channel, and voice identifiers with Web Crypto without changing synchronous APIs. ([#25462](https://github.com/mastra-ai/mastra/pull/25462))

## 0.2.2

### Patch Changes

- Update README to include accurate, up-to-date information ([#22858](https://github.com/mastra-ai/mastra/pull/22858))

- Remove `CHANGELOG.md` from distributed npm files resulting in reduced package size ([#22737](https://github.com/mastra-ai/mastra/pull/22737))

## 0.2.2-alpha.1

### Patch Changes

- Update README to include accurate, up-to-date information ([#22858](https://github.com/mastra-ai/mastra/pull/22858))

## 0.2.2-alpha.0

### Patch Changes

- Remove `CHANGELOG.md` from distributed npm files resulting in reduced package size ([#22737](https://github.com/mastra-ai/mastra/pull/22737))

## 0.2.1

### Patch Changes

- dependencies updates: ([#20406](https://github.com/mastra-ai/mastra/pull/20406))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1095.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1095.0) (from `^3.1058.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.72` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.72) (from `^3.972.48`, in `dependencies`)

## 0.2.1-alpha.0

### Patch Changes

- dependencies updates: ([#20406](https://github.com/mastra-ai/mastra/pull/20406))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1095.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1095.0) (from `^3.1058.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.72` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.72) (from `^3.972.48`, in `dependencies`)

## 0.2.0

### Minor Changes

- Random bump ([#18178](https://github.com/mastra-ai/mastra/pull/18178))

## 0.2.0-alpha.0

### Minor Changes

- Random bump ([#18178](https://github.com/mastra-ai/mastra/pull/18178))

## 0.1.4

### Patch Changes

- Security remediation for the 2026-06-17 "easy-day-js" supply-chain incident. Patch bump to publish clean versions and move the `latest` dist-tag forward, superseding the compromised versions that declared the malicious `easy-day-js` dependency. ([#18056](https://github.com/mastra-ai/mastra/pull/18056))

## 0.1.4-alpha.0

### Patch Changes

- Security remediation for the 2026-06-17 "easy-day-js" supply-chain incident. Patch bump to publish clean versions and move the `latest` dist-tag forward, superseding the compromised versions that declared the malicious `easy-day-js` dependency. ([#18056](https://github.com/mastra-ai/mastra/pull/18056))

## 0.1.3

### Patch Changes

- dependencies updates: ([#17521](https://github.com/mastra-ai/mastra/pull/17521))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1057.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1057.0) (from `^3.1040.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.47` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.47) (from `^3.972.38`, in `dependencies`)

- dependencies updates: ([#17600](https://github.com/mastra-ai/mastra/pull/17600))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1058.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1058.0) (from `^3.1057.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.48` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.48) (from `^3.972.47`, in `dependencies`)

## 0.1.3-alpha.0

### Patch Changes

- dependencies updates: ([#17521](https://github.com/mastra-ai/mastra/pull/17521))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1057.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1057.0) (from `^3.1040.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.47` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.47) (from `^3.972.38`, in `dependencies`)

- dependencies updates: ([#17600](https://github.com/mastra-ai/mastra/pull/17600))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1058.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1058.0) (from `^3.1057.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.48` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.48) (from `^3.972.47`, in `dependencies`)

## 0.1.2

### Patch Changes

- Moved shared voice primitives and route metadata into the new `@internal/voice` package so voice providers no longer depend on `@mastra/core` and server voice routes share the same route definitions. ([#16725](https://github.com/mastra-ai/mastra/pull/16725))

  `@mastra/core/voice` continues to re-export the voice APIs for backwards compatibility.

## 0.1.2-alpha.0

### Patch Changes

- Moved shared voice primitives and route metadata into the new `@internal/voice` package so voice providers no longer depend on `@mastra/core` and server voice routes share the same route definitions. ([#16725](https://github.com/mastra-ai/mastra/pull/16725))

  `@mastra/core/voice` continues to re-export the voice APIs for backwards compatibility.

## 0.1.1

### Patch Changes

- dependencies updates: ([#16127](https://github.com/mastra-ai/mastra/pull/16127))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1040.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1040.0) (from `^3.993.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.38` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.38) (from `^3.972.10`, in `dependencies`)
- Updated dependencies [[`6dcd65f`](https://github.com/mastra-ai/mastra/commit/6dcd65f2a34069e6dc43ba35f1d11119b9b40bef), [`86c0298`](https://github.com/mastra-ai/mastra/commit/86c0298e647306423c842f9d5ac827bd616bd13d), [`c05c9a1`](https://github.com/mastra-ai/mastra/commit/c05c9a13230988cef6d438a62f37760f31927bc7), [`ca28c23`](https://github.com/mastra-ai/mastra/commit/ca28c232a2f18801a6cf20fe053479237b4d4fb0), [`e24aacb`](https://github.com/mastra-ai/mastra/commit/e24aacba07bd66f5d95b636dc24016fca26b52cf), [`7679a63`](https://github.com/mastra-ai/mastra/commit/7679a634eae8e8ca459fd87538fdf72b4389b07f), [`7fce309`](https://github.com/mastra-ai/mastra/commit/7fce30912b14170bfc41f0ac736cca0f39fe0cd4), [`1d64a76`](https://github.com/mastra-ai/mastra/commit/1d64a765861a0772ea187bab76e5ed37bf82d042), [`1c2dda8`](https://github.com/mastra-ai/mastra/commit/1c2dda805fbfccc0abf55d4cb20cc34402dc3f0c), [`c721164`](https://github.com/mastra-ai/mastra/commit/c7211643f7ac861f83b19a3757cc921487fc9d75), [`1b55954`](https://github.com/mastra-ai/mastra/commit/1b559541c1e08a10e49d01ffc51a634dfc37a286), [`7997c2e`](https://github.com/mastra-ai/mastra/commit/7997c2e55ddd121562a4098cd8d2b89c68433bf1), [`5adc55e`](https://github.com/mastra-ai/mastra/commit/5adc55e63407be8ee977914957d68bcc2a075ceb), [`7679a63`](https://github.com/mastra-ai/mastra/commit/7679a634eae8e8ca459fd87538fdf72b4389b07f), [`a0d9b6d`](https://github.com/mastra-ai/mastra/commit/a0d9b6d6b810aeaa9e177a0dcc99a4402e609634), [`e97ccb9`](https://github.com/mastra-ai/mastra/commit/e97ccb900f8b7a390ce82c9f8eb8d6eb2c5e3777), [`c5daf48`](https://github.com/mastra-ai/mastra/commit/c5daf48556e98c46ae06caf00f92c249912007e9), [`70017d7`](https://github.com/mastra-ai/mastra/commit/70017d72ab741b5d7040e2a15c251a317782e39e), [`cd96779`](https://github.com/mastra-ai/mastra/commit/cd9677937f113b2856dc8b9f3d4bdabcee58bb2e), [`b0c7022`](https://github.com/mastra-ai/mastra/commit/b0c70224f80dad7c0cdbfb22cbff22e0f75c064f), [`e4942bc`](https://github.com/mastra-ai/mastra/commit/e4942bc7fdc903572f7d84f26d5e15f9d39c763d)]:
  - @mastra/core@1.32.0

## 0.1.1-alpha.0

### Patch Changes

- dependencies updates: ([#16127](https://github.com/mastra-ai/mastra/pull/16127))
  - Updated dependency [`@aws-sdk/client-bedrock-runtime@^3.1040.0` ↗︎](https://www.npmjs.com/package/@aws-sdk/client-bedrock-runtime/v/3.1040.0) (from `^3.993.0`, in `dependencies`)
  - Updated dependency [`@aws-sdk/credential-provider-node@^3.972.38` ↗︎](https://www.npmjs.com/package/@aws-sdk/credential-provider-node/v/3.972.38) (from `^3.972.10`, in `dependencies`)
- Updated dependencies [[`86c0298`](https://github.com/mastra-ai/mastra/commit/86c0298e647306423c842f9d5ac827bd616bd13d), [`7fce309`](https://github.com/mastra-ai/mastra/commit/7fce30912b14170bfc41f0ac736cca0f39fe0cd4), [`7997c2e`](https://github.com/mastra-ai/mastra/commit/7997c2e55ddd121562a4098cd8d2b89c68433bf1), [`e97ccb9`](https://github.com/mastra-ai/mastra/commit/e97ccb900f8b7a390ce82c9f8eb8d6eb2c5e3777), [`c5daf48`](https://github.com/mastra-ai/mastra/commit/c5daf48556e98c46ae06caf00f92c249912007e9), [`cd96779`](https://github.com/mastra-ai/mastra/commit/cd9677937f113b2856dc8b9f3d4bdabcee58bb2e)]:
  - @mastra/core@1.32.0-alpha.2

## 0.1.0

### Minor Changes

- Add new `@mastra/voice-aws-nova-sonic` voice provider for AWS Bedrock Nova 2 Sonic. ([#13232](https://github.com/mastra-ai/mastra/pull/13232))

  The provider exposes a real-time bidirectional voice interface backed by the
  `InvokeModelWithBidirectionalStreamCommand` API on AWS Bedrock, including:
  - Live microphone streaming (`send` / `listen`) and assistant audio playback
    via `speaking` events
  - Live transcription via `writing` events with `SPECULATIVE` / `FINAL`
    generation stages
  - Barge-in / interrupt detection
  - Speaker selection across all 18 Nova Sonic voices and configurable
    endpointing sensitivity
  - Tool calling with per-session `RequestContext`
  - Configurable AWS region, model id, credentials (or default credential
    provider chain), and inference / turn-detection parameters

### Patch Changes

- Updated dependencies [[`1723e09`](https://github.com/mastra-ai/mastra/commit/1723e099829892419ddbfe49287acfeac2522724), [`629f9e9`](https://github.com/mastra-ai/mastra/commit/629f9e9a7e56aa8f129515a3923c5813298790c7), [`25168fb`](https://github.com/mastra-ai/mastra/commit/25168fb9c1de9db7f8171df4f58ceb842c53aa29), [`ab34b5a`](https://github.com/mastra-ai/mastra/commit/ab34b5a2191b8e4353df1dbf7b9155e7d6628d79), [`5fb6c2a`](https://github.com/mastra-ai/mastra/commit/5fb6c2a95c1843cc231704b91354311fc1f34a71), [`2b0f355`](https://github.com/mastra-ai/mastra/commit/2b0f3553be3e9e5524da539a66e5cf82668440a4), [`394f0cf`](https://github.com/mastra-ai/mastra/commit/394f0cfc31e6b4d801219fdef2e9cc69e5bc8682), [`b2deb29`](https://github.com/mastra-ai/mastra/commit/b2deb29412b300c868655b5840463614fbb7962d), [`66644be`](https://github.com/mastra-ai/mastra/commit/66644beac1aa560f0e417956ff007c89341dc382), [`e109607`](https://github.com/mastra-ai/mastra/commit/e10960749251e34d46b480a20648c490fd30381b), [`310b953`](https://github.com/mastra-ai/mastra/commit/310b95345f302dcd5ba3ed862bdc96f059d44122), [`3d7f709`](https://github.com/mastra-ai/mastra/commit/3d7f709b615e588050bb6283c4ee5cfe2978cbde), [`48a42f1`](https://github.com/mastra-ai/mastra/commit/48a42f114a4006a95e0b7a1b5ad1a24815a175c2), [`8091c7c`](https://github.com/mastra-ai/mastra/commit/8091c7c944d15e13fef6d61b6cfd903f158d4006), [`2c83efc`](https://github.com/mastra-ai/mastra/commit/2c83efc4482b3efe50830e3b8b4ba9a8d219edff), [`43f0e1d`](https://github.com/mastra-ai/mastra/commit/43f0e1d5d5a74ba6fc746f2ad89ebe0c64777a7d), [`da0b9e2`](https://github.com/mastra-ai/mastra/commit/da0b9e2ba7ecc560213b426d6c097fe63946086e), [`282a10c`](https://github.com/mastra-ai/mastra/commit/282a10c9446e9922afe80e10e3770481c8ac8a28), [`04151c7`](https://github.com/mastra-ai/mastra/commit/04151c7dcea934b4fe9076708a23fac161195414), [`8091c7c`](https://github.com/mastra-ai/mastra/commit/8091c7c944d15e13fef6d61b6cfd903f158d4006)]:
  - @mastra/core@1.31.0

## 0.1.0-alpha.0

### Minor Changes

- Add new `@mastra/voice-aws-nova-sonic` voice provider for AWS Bedrock Nova 2 Sonic. ([#13232](https://github.com/mastra-ai/mastra/pull/13232))

  The provider exposes a real-time bidirectional voice interface backed by the
  `InvokeModelWithBidirectionalStreamCommand` API on AWS Bedrock, including:
  - Live microphone streaming (`send` / `listen`) and assistant audio playback
    via `speaking` events
  - Live transcription via `writing` events with `SPECULATIVE` / `FINAL`
    generation stages
  - Barge-in / interrupt detection
  - Speaker selection across all 18 Nova Sonic voices and configurable
    endpointing sensitivity
  - Tool calling with per-session `RequestContext`
  - Configurable AWS region, model id, credentials (or default credential
    provider chain), and inference / turn-detection parameters
