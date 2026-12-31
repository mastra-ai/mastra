# Contribute to this template

Make changes under `templates/template-workflow-approvals-resend` in the [Mastra monorepo](https://github.com/mastra-ai/mastra). Follow the [Mastra contribution guidelines](https://github.com/mastra-ai/mastra/blob/main/CONTRIBUTING.md).

## Run the checks

Use Node.js 22.13+ within the 22 release line, or Node.js 24. From the template directory, run:

```sh
npm install
npm run format:check
npm run typecheck
npm test
```

The test suite uses temporary storage and controlled provider endpoints, so it runs without service credentials. Use the `test:*` scripts in [package.json](package.json) to run individual suites. When you change workflow behavior, include what happened to the original run and its stored outcome in your verification notes.

For changes to the review page or approval routes, install Chromium and run the browser suite. It uses OpenSSL to create a temporary certificate for its local HTTPS server.

```sh
npx playwright-core install chromium
npm run test:approval-browser
```

Run inbox checks separately using your own test accounts. [Check live email delivery](docs/troubleshoot-approvals.md#check-live-email-delivery)
