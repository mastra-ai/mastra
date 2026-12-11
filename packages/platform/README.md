# @mastra/platform (experimental)

Hosted Mastra Platform clients for managed agents, Memory, Knowledge, and Browser, with Sandbox and Filesystem re-exported from the `@mastra/platform-workspace` dependency.

## Installation

```sh
npm install @mastra/platform
```

## Usage

Set `MASTRA_PLATFORM_ACCESS_TOKEN` (or `MASTRA_PLATFORM_SECRET_KEY`). `PlatformMemory` also needs `MASTRA_MEMORY_INSTANCE_ID` and `PlatformKnowledge` needs `MASTRA_KNOWLEDGE_INSTANCE_ID`; the example below uses both, so set both IDs. Obtain your instance IDs and credentials from Mastra Platform.

```ts
import { Agent } from '@mastra/core/agent';
import { PlatformMemory, PlatformKnowledge } from '@mastra/platform';

const model = 'openai/gpt-4o-mini';
const agent = new Agent({
  name: 'assistant',
  model,
  memory: new PlatformMemory(),
});
const knowledge = new PlatformKnowledge();
```

`PlatformSandbox` and `PlatformFilesystem` are also available from `@mastra/platform`.

### Managed agents

`MastraPlatform` creates and runs agents hosted on Mastra Platform. Use a project access token: it names its project, so `projectId` is only needed for other tokens (or set `MASTRA_PROJECT_ID`).

To work in other projects with the same credentials, `platform.getProject(projectId)` returns a `MastraProject`: everything below (`listAgents()`, `createAgent()`, `getMemory()`, ...) without passing the project ID again. `new MastraProject({ accessToken, projectId })` works on its own too.

```ts
import { MastraPlatform } from '@mastra/platform';

const platform = new MastraPlatform({ accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN });

// Once per project, before its first managed agent (or run `mastra agents setup`).
await platform.setupAgents();

const agent = await platform.createAgent({
  name: 'Support',
  instructions: 'Answer billing questions.',
  model: 'openai/gpt-5-mini',
});

const response = await agent.stream('Where is my invoice?', {
  memory: { thread: 'thread-1', resource: 'user-1' },
});
for await (const text of response.textStream) process.stdout.write(text);

const { messages } = await agent.listMessages('thread-1', { resourceId: 'user-1' });
```

A managed agent is a Mastra `Agent` that runs on the Platform: `stream` and `generate` return the same output a local agent does, and you can register it in `new Mastra({ agents })`, hand it to another agent as a sub-agent, or run it as a workflow step. Every run acts for an end user, whose memory, threads, and connected accounts it uses. Pass `memory.resource` or `resourceId`; in a workflow step or a server route, the request context's end user is used. Use `await platform.getAgent(id)` for an existing agent; agents also have `details`, `update`, `delete`, and `listThreads`.

### Memory, knowledge, connected accounts, and sandboxes

The same client reaches the project's other services with the same token.

```ts
// Memory and Knowledge instances (IDs fall back to MASTRA_MEMORY_INSTANCE_ID / MASTRA_KNOWLEDGE_INSTANCE_ID)
const memory = platform.getMemory({ instanceId: 'mem_123' });
const { threads } = await memory.client.listThreads({ resourceId: 'user-1' });
const knowledge = platform.getKnowledge({ instanceId: 'kn_123' });

// Connect an end user's GitHub account: send them to connectUrl to sign in
const user = platform.connect.withResource('user-1');
const { connectionId } = await user.createConnectSession('github');
const { connectUrl } = await user.getConnectUrl(connectionId);
const connections = await user.listConnections();

// Start a sandbox and run a command in it
const sandbox = await platform.createSandbox({ environmentId: 'env_123' });
const { stdout } = await sandbox.executeCommand('ls', ['-la']);

// Later, reconnect to it by ID (fails if it no longer exists)
const again = await platform.getSandbox(sandbox.sandboxId!);
const sandboxes = await platform.sandboxes.list('env_123');

// Or run one command through the Platform, without connecting to the sandbox's provider
const result = await platform.sandboxes.exec(sandbox.sandboxId!, 'npm test', { cwd: 'app', timeoutSeconds: 120 });

// A provisioned file system, for a Workspace
const workspace = new Workspace({ filesystem: await platform.getFilesystem('bucket_123') });

// A provisioned database as Mastra storage
const mastra = new Mastra({ storage: await platform.getStorage('db_123') });
```

Each of these is the framework type it stands in for: `getMemory` returns a `MastraMemory`, `getKnowledge` a `Knowledge`, `getFilesystem` a `MastraFilesystem`, `createSandbox` and `getSandbox` a `MastraSandbox`, and `getStorage` a `MastraStorage`. `connect` is the `ConnectClient` from `@mastra/connect`; an end user's connections are visible to, and removable by, only that end user. `getStorage` loads the store for the database's kind, so install it alongside: `@mastra/libsql` for Turso, `@mastra/pg` for Neon and Postgres, `@mastra/redis` for Redis. Sandboxes run on E2B, whatever `SANDBOX_PROVIDER` is set to. `createSandbox` with a `sandboxId` reattaches if it can and otherwise starts a new one.

### Provisioning projects

Signed in as an organization member (for example with a token from `mastra auth tokens create`), the same client creates projects and provisions what runs in them. Provisioning runs in the background: `create` returns the resource while it is still `provisioning`, and `waitUntilReady` polls until it is ready, throwing `MastraPlatformError` if provisioning fails.

```ts
const platform = new MastraPlatform({ accessToken: process.env.MASTRA_API_TOKEN, organizationId: 'org_123' });

const created = await platform.projects.create({ name: 'Support Desk' });
const project = platform.getProject(created.id);
await project.setupAgents();

const [production] = await project.environments.list();
const memory = await project.memoryInstances.create({ name: 'support-memory' });
await project.memoryInstances.waitUntilReady(memory.id);

const database = await project.databases.create({ kind: 'turso', name: 'app-db' });
await project.databases.waitUntilReady(database.id);
const { envVars } = await project.databases.connection(database.id);

const files = await project.filesystems.create({ environmentId: production.id, name: 'uploads' });
```

Creating Memory instances, Knowledge instances, and databases requires the `admin` role. The `mastra projects`, `mastra agents`, `mastra memory`, `mastra knowledge`, `mastra filesystems`, and `mastra sandboxes` [CLI commands](https://mastra.ai/reference/cli/mastra#mastra-platform-commands) manage those resources from the terminal, and [`mastra env db`](https://mastra.ai/reference/cli/mastra#mastra-env-db) manages databases.

### Environments

`project.environments` manages a project's environments: their variables, deploys, and lifecycle.

```ts
const staging = await project.environments.create({ name: 'Staging', type: 'staging', branch: 'develop' });

// Change some variables and keep the rest. They take effect on the next deploy or restart.
await project.environments.setVars(staging.id, { LOG_LEVEL: 'debug', OPENAI_API_KEY: process.env.OPENAI_API_KEY! });
await project.environments.unsetVars(staging.id, ['LEGACY_FLAG']);
// Once `mastra deploy` has deployed it, restart to apply the change. A never-deployed environment refuses.
await project.environments.restart(staging.id);

const [latest] = await project.environments.listDeploys(staging.id);
console.log(latest.status, await project.environments.deployLogs(staging.id, latest.id));

await project.environments.delete(staging.id); // restore() brings it back until `undoUntil`
```

Where the project keeps secrets encrypted, a secret reads back as `__mastra_secret__`. `setVars` and `unsetVars` send it back as is, which keeps the stored secret. They read the variables and write them all back, so a change someone else saves in between is lost. Deploying is done with `mastra deploy`.

### Gateway

`project.gateway` manages the project's [Mastra Gateway](https://mastra.ai/docs/mastra-platform/gateway/overview) keys and reports their usage. An agent calls Gateway models as `mastra/<model>` with a key in `MASTRA_GATEWAY_API_KEY`.

```ts
const { keyId, apiKey } = await project.gateway.createKey({
  label: 'support-backend',
  allowedModels: ['openai/gpt-5-mini'],
  spendLimit: { limitUsd: '50', reset: { every: 1, unit: 'month' } },
});
// `apiKey` is only returned now: store it as MASTRA_GATEWAY_API_KEY.

const budget = await project.gateway.keyBudget(keyId); // null for a key without a spend limit
await project.gateway.updateKey(keyId, { spendLimit: { limitUsd: '100' } });

const byModel = await project.gateway.usage({ from: '2026-11-01', to: '2026-11-30', groupBy: 'model' });
const models = await project.gateway.listModels({ region: 'eu' });

await project.gateway.revokeKey(keyId);
```

`updateKey` applies on top of the key's current settings. Pass `expectedRevision` (a key's `policyRevision`) to have it refused when someone changed the key since you read it.

### Datasets and experiments

`project.datasets` has the same methods as `mastra.datasets`, and the datasets it returns have the same methods as `Dataset` from `@mastra/core/datasets`. Reads and writes go to the project's datasets, which Studio shows. Code written against `mastra.datasets` works when given `{ datasets: project.datasets }`.

#### Run an experiment

`dataset.startExperiment` runs an agent or a function over the dataset's items on your machine and saves the experiment on the Platform: it's created when the run starts, each item's result and scores are uploaded as the item finishes, and it's finalized when the run ends. Results and scores show in Studio.

```ts
import { Mastra } from '@mastra/core/mastra';
import { MastraProject } from '@mastra/platform';

const project = new MastraProject(); // reads MASTRA_PLATFORM_ACCESS_TOKEN and MASTRA_PROJECT_ID
const mastra = new Mastra({ agents: { support }, scorers: { accuracy } });

const dataset = await project.datasets.get({ id: 'ds_123' });
const summary = await dataset.startExperiment({
  target: mastra.getAgent('support'),
  scorers: [accuracy],
  name: 'baseline',
  maxConcurrency: 5,
});
console.log(`${summary.succeededCount}/${summary.totalItems} succeeded`, summary.experimentId);
```

Pass `target` (an agent registered in your `Mastra`) or `task` (a function of each item's `input`). The rest are core's options: `scorers`, the lifecycle hooks, `onEvent`, `signal`, `maxConcurrency`, `itemTimeout`, `maxRetries`, `requestContext`, `version`, `name`, `metadata`, `provenance` and `grouping`. `startExperimentAsync` takes the same options and resolves once the Platform experiment exists; the run continues in your process, and a failure after it started is logged.

```ts
await dataset.startExperiment({ task: async ({ input }) => answer(input), scorers: [accuracy] });
```

- Scorers run on your machine, as `MastraScorer`s or, with an agent `target`, IDs of scorers registered in its `Mastra`. Scorers attached to the dataset or its items on the Platform don't run here.
- Concurrency, timeouts and retries apply on your machine.
- The experiment's `metadata.mastra` records what ran (`{ runner: 'local', targetType, targetId }`), unless you set `metadata.mastra` yourself. The Platform experiment has no target of its own.
- Uploads run one at a time, in the order items finish, even when items run concurrently; the target's calls usually take far longer.
- Errors are core's: an unknown scorer throws before anything is created, and a `beforeAll` that throws or a cancelled `signal` returns a summary with `status: 'failed'`. The Platform experiment is then finalized as `failed`, with the items that never ran counted as skipped. So is a run where every item failed, or one stopped by failed uploads. A Platform on a core older than this release ignores the status and records `completed`.

The experiment is finalized when the run ends, even when some uploads failed. The summary is core's `ExperimentSummary`, with every output and score in `results`:

- A failed upload doesn't stop the run. Uploads are retried, and failed ones once more after the run. An item whose result still couldn't be uploaded gets `persistenceError` in `results` and counts in `persistenceFailures`, as when core can't save a result to storage, and shows as skipped on the Platform. A finalized experiment takes no more results, so rerun the experiment to fill them in. After 3 uploads fail in a row, the run stops instead: it finalizes what was uploaded and throws core's `EXPERIMENT_EVENT_OBSERVER_FAILED`, with the upload error as its `cause`.
- `scoreFailures` lists scores that may be missing on the Platform, because the scorer failed or the Platform couldn't confirm it stored the score.
- When the experiment can't be finalized, even after retrying, `startExperiment` throws a `MastraError` with the ID `PLATFORM_EXPERIMENT_NOT_FINALIZED`. Its `details` hold the experiment's `experimentId` and the `status` it should get, and its `cause` is the error that stopped the run, or the `MastraPlatformError` from finalizing when the run itself finished. The experiment stays running, with every result that could be uploaded. Once the Platform is reachable, close it with `dataset.finalizeExperiment(error.details)`.

#### Run a managed agent

Get a managed agent with `project.getAgent`, register it in your `Mastra`, and pass it as `target`. Each item runs on the Platform, driven and scored from your machine, and is a billed agent call.

```ts
const support = await project.getAgent('agent_123');
const mastra = new Mastra({ agents: { support } });

await dataset.startExperiment({ target: support, scorers: [accuracy] });
```

- Each item runs in a thread of its own, under the resource `dataset-experiment:<experimentId>:thread:<threadId>`, so the threads show in the agent's thread history on the Platform. Set `mastra__resourceId` in `requestContext` to run the items as one of your end users instead, with their connections.
- An item that times out locally (`itemTimeout`) cancels its request, but the run may continue on the Platform.
- Results aren't linked to the Platform run's trace.
- Options that change a local run throw instead of being ignored: `agentModel`, `agentVersion`, `versions`, `unmockedToolPolicy: 'deny'`, and items with `toolMocks`, since the Platform runs the agent's real tools.

To run a managed agent on the Platform itself, with scorers stored there, start the experiment from the Platform UI.

#### Drive an experiment yourself

To run items with your own runner, create an experiment, submit each item's result with any scores, and finalize it.

```ts
const { version } = await dataset.getDetails();
const { experimentId } = await dataset.createExperiment({ name: 'baseline', version });
for (const item of await dataset.listItems({ version })) {
  const output = await answer(item.input);
  const { scoreFailures } = await dataset.submitExperimentResult({
    experimentId,
    itemId: item.id,
    output,
    scores: [{ scorerId: 'accuracy', score: output === item.groundTruth ? 1 : 0 }],
    completedAt: new Date(),
  });
  if (scoreFailures.length > 0) console.warn(`Scores not confirmed for ${item.id}`, scoreFailures);
}
await dataset.finalizeExperiment({ experimentId });
```

`submitExperimentResult` saves the result before its scores. When the Platform can't confirm the scores were stored (for example, the organization is paused on quota or the score collector timed out), the call still resolves. It returns the row currently stored for that item and attempt, read back without writing it again, and lists every scorer submitted in that call in `scoreFailures`. Some of those scores may have been stored. If another submission for the same item and attempt replaced the row in the meantime, the returned row is that submission's, while `scoreFailures` still describes the scores from your call. Submitting the same result again sends the same score IDs, since they're derived from the experiment, item, attempt, and scorer.

#### Compare experiments

Compare two to ten experiments of one dataset with `project.datasets.compareExperiments`. Each item comes back with every experiment's output and scores, the first experiment as the baseline unless `baselineId` names another. Studio's Experiments page compares them too.

```ts
const { baselineId, items } = await project.datasets.compareExperiments({ experimentIds: [baseline, candidate] });
```

#### Requirements and limits

The project needs managed agents set up (`project.setupAgents()`), since its datasets live in their database, and observability on to store scores. The token needs `datasets:write` and `experiments:write`; comparing only needs `experiments:read`.

Requests that hit a rate limit (429) are retried with backoff. Server errors (5xx) and dropped connections are retried for calls that are safe to repeat: reads, updates, submitting a result, finalizing, comparing, creating an experiment with an `id`, and adding items that all have an `externalId`. Other creates are sent once, since the Platform may have applied them before failing.

Some core options aren't available and throw a `MastraPlatformError` (status 400, with `body.code` naming the refusal) instead of being ignored:

- The Platform assigns dataset IDs, so `create` takes no `id`.
- Experiments created from code have no target, so `createExperiment` takes no `targetType`, `targetId`, or `scorers`. Record what ran in `metadata` or `provenance`.
- `startExperiment` takes an agent as `target`, not `targetType` and `targetId`, and doesn't take `persistence` or `durable`.
- `runExperimentItem` isn't supported, and neither are the tenancy options (`organizationId`, `projectId`).

Errors the Platform answers with also throw `MastraPlatformError`, carrying its status and body. As with `mastra.datasets`, `get` throws core's `DATASET_NOT_FOUND` for a missing dataset, and `getItem` and `getExperiment` return `null`.

### Hosted browser

`PlatformBrowser` starts hosted browsers in your Mastra Platform project and connects the agent to them. `createBrowser` returns one for the project; it needs an `environmentId` or `MASTRA_ENVIRONMENT_ID`.

```ts
import { Agent } from '@mastra/core/agent';
import { MastraPlatform } from '@mastra/platform';

const platform = new MastraPlatform({ accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN });

const agent = new Agent({
  id: 'browser-agent',
  name: 'Browser Agent',
  instructions: 'You browse the web to answer questions.',
  model: 'openai/gpt-4o-mini',
  browser: platform.createBrowser({ environmentId: 'env_123', session: { idleTimeoutSeconds: 600 } }),
});
```

By default each thread gets its own browser, which ends when the thread session closes. Use `scope: 'shared'` for one browser across threads. Session settings such as `idleTimeoutSeconds`, `maxDurationSeconds`, `stealth` and `recording` go under `session`. Hosted browsers must be enabled for your organization.

`new PlatformBrowser({ environmentId })` also works on its own, with `MASTRA_PLATFORM_ACCESS_TOKEN` (or `MASTRA_PLATFORM_SECRET_KEY`) and `MASTRA_PROJECT_ID`.

`platform.browsers` manages the sessions themselves: list them, watch one, read its activity and recordings, or end it.

```ts
const [session] = await platform.browsers.list('env_123');
if (session) {
  const { url } = await platform.browsers.liveView(session.id);
  await platform.browsers.end(session.id);
}
const usage = await platform.browsers.usage('env_123', { days: 7 });
```

Treat CDP and live view URLs as secrets: anyone holding one can drive or watch the browser until it expires.

### Knowledge transport contract

- `POST {apiUrl}/v1/knowledge/{instanceId}/operations/{operation}` with `Authorization: Bearer {accessToken}` and JSON body `{ input }`; returns `{ result }`.
- `instanceId` and `apiUrl` come from options or `MASTRA_KNOWLEDGE_INSTANCE_ID` and `MASTRA_KNOWLEDGE_API_URL`; `apiUrl` defaults to `https://knowledge-api.mastra.ai`. The service derives the authorized project from the instance and credential; `projectId` is accepted for compatibility but is not sent.
- `renameScopeDeclaration` is not forwarded and rejects with `KnowledgeUnsupportedCapabilityError`: its `check` callback cannot be sent to the hosted store.
- Credential priority: option `accessToken`, `MASTRA_KNOWLEDGE_ACCESS_TOKEN` (a Knowledge-only token, used when set and non-empty), `MASTRA_PLATFORM_ACCESS_TOKEN`, `MASTRA_PLATFORM_SECRET_KEY`.
- The server checks that the instance belongs to the credential's organization and, for project-bound tokens, its project; it allowlists page-store operations and never accepts a connection string from the caller.
- Hosted Knowledge requires a core and PostgreSQL adapter release implementing the Knowledge pages-v4 contract; production release alignment remains pending.

## Documentation

`PlatformKnowledge` extends core `Knowledge` and delegates schema-v4 page-store operations to the hosted service. The provider, connection string, importer, and sync scheduler belong to Platform rather than this client. For general API concepts, see [Mastra documentation](https://mastra.ai/docs).

### Verification matrix

The same scenarios must run once with core `Knowledge` on local PostgreSQL and again with `PlatformKnowledge` against Compose-backed Platform: scope materialization and discovery; nested page create/update/move/delete; search and read; notes and links; pin visibility; editor/viewer access; agent tool attachment, including denial across scopes. Connect-backed source provisioning, import, and incremental re-sync require a separate linked-source scenario; host page writes alone do not prove this integration.

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/packages/platform/CHANGELOG.md).

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
