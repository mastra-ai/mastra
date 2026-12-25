---
'@mastra/playground-ui': minor
---

`ProviderLogo` and `ProviderMark` now accept a missing provider. They keep the mark's tile at the same size with nothing drawn in it, so model rows without a known provider line up with the rest. `ProviderMark` replaces `BreakdownModelMark` in metrics and dashboard tables.

**Breaking:** removed `AiIcon` (`@mastra/playground-ui/icons/AiIcon`). Its only use was the old no-provider fallback. For a model with no provider, use `<ProviderMark provider={undefined} />` or `<ProviderLogo providerId={undefined} />`.
