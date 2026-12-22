# Contributing

The [Mastra monorepo](https://github.com/mastra-ai/mastra) is the source for this template.

1. Fork the [Mastra monorepo](https://github.com/mastra-ai/mastra).
2. Find this template in [templates/template-agent-feature-flags](https://github.com/mastra-ai/mastra/tree/main/templates/template-agent-feature-flags).
3. Make your changes and follow the [Mastra contribution guidelines](https://github.com/mastra-ai/mastra/blob/main/CONTRIBUTING.md).
4. Open a pull request against the monorepo.

Accepted changes are synchronized to the standalone repository.

## Run the checks

Use Node.js 22.22 or later in the 22 release line, or 24.11 or later in the 24 release line. Run these commands from the template directory.

```sh
npm install
npm run format:check
npm run typecheck
npm test
```

The automated suite uses local storage and controlled provider endpoints. It runs without OpenAI or PostHog credentials. Use the [PostHog demo setup](docs/posthog-setup.md) for live verification.
