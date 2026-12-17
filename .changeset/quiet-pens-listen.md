---
'@mastra/observability': patch
'@mastra/otel-exporter': patch
'@mastra/core': patch
---

Fixed model call spans dropping the model's reasoning and the results of provider-executed tools such as OpenAI or Anthropic web search. `MODEL_INFERENCE` output now includes `reasoningText` and `toolResults`, and `gen_ai.output.messages` exports them as `reasoning`, `server_tool_call` and `server_tool_call_response` parts.
