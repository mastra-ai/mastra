---
'@mastra/memory': patch
---

Fixed Observational Memory `model: 'auto'` reusing the main model for the Observer and Reflector when the main model is a router that exposes no `id`, such as a router with a custom gateway. When you pass `resolveModel`, `auto` now reads the router's provider and model name and resolves the provider's low-cost model through your `resolveModel`, for example `anthropic/claude-haiku-4-5` for `anthropic/claude-opus-5-5`. Without `resolveModel`, such a router is still reused as configured.
