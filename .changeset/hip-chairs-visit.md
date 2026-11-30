---
'@mastra/playground-ui': minor
---

Added notices to the model picker. Give a provider a `notice` (a message and an optional action, like "Add credits") while its models can't run: the picker shows it under the filters, and its trigger turns the warning color while that provider's model is picked. A `recommended` provider always shows in the filters with a Recommended badge. Also added `EnvVariablesField`, for environment variables to paste into `.env`, and `ModelNotice` now takes an `action` and shows variable names as inline code.
