# Model Selection Reference

Use this reference when choosing or validating Mastra model strings.

## Model format

Always use `"provider/model-name"` when defining models with Mastra's model router.

## Verify provider keys and model names

Use the provider registry script to look up available providers and models. The `scripts/` path is relative to the `mastra` skill directory, so run these commands from there, or pass the full path (for example `node .agents/skills/mastra/scripts/provider-registry.mjs --list` from your project root):

```bash
# List all available providers
node scripts/provider-registry.mjs --list

# List all models for a specific provider, sorted newest first
node scripts/provider-registry.mjs --provider openai
node scripts/provider-registry.mjs --provider anthropic

# List live Mastra Gateway chat models as mastra/<provider>/<model> IDs
node scripts/provider-registry.mjs --provider mastra
```

For Mastra Gateway setup, see [`gateway.md`](gateway.md).

Before writing any model ID, whether the user named it or you chose it, run the script to verify that the provider key and model name are valid. Do not write model names from memory because they change frequently.

## Recommended defaults

If the user did not name a model, use the provider's recommended default. These are the models `mastra init` writes for each provider:

| Provider  | Recommended default           |
| --------- | ----------------------------- |
| OpenAI    | `openai/gpt-6.1-sol`          |
| Anthropic | `anthropic/claude-sonnet-5-5` |
| Google    | `google/gemini-3.8-flash`     |

`--provider` prints the provider's recommended default, and `--list` prints all three, when the installed registry lists the model and has not deprecated it. If the script prints no recommendation for a provider, pick a current model from its list. Verify the recommended default with the script like any other model ID.

For new-project scaffolds, see [`create-mastra.md`](create-mastra.md).
