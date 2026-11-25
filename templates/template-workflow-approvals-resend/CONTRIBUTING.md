# Contributing

This template is maintained in the [Mastra fork](https://github.com/drantunes/mastra) during development. Its source lives in `templates/template-workflow-approvals-resend`.

1. Make changes in that template directory and follow the [Mastra contribution guidelines](https://github.com/mastra-ai/mastra/blob/main/CONTRIBUTING.md).
2. Run the checks below and include the results with your change. For workflow behavior, describe what happened to the original run and its persisted outcome.

## Validate changes

Run the template checks from this directory with Node.js 22.13+ or 24.

```sh
npm install
npm run format:check
npm run typecheck
npm test
```

`npm test` runs the credential-free suites against temporary storage, with controlled provider endpoints where needed. The individual `test:*` scripts in `package.json` target specific suites.

For changes to the review page or routes, install Chromium and run the browser test. It uses OpenSSL to create a temporary certificate for the local HTTPS fixture.

```sh
npx playwright-core install chromium
npm run test:approval-browser
```

Run live inbox checks separately with your own test accounts. [Operations and recovery](docs/operations.md#verify-live-delivery)
