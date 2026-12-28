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

// Once per project, before its first managed agent.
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

A managed agent is a Mastra `Agent` that runs on the Platform: `stream` and `generate` return the same output a local agent does, and you can register it in `new Mastra({ agents })`, hand it to another agent as a sub-agent, or run it as a workflow step. Every run acts for an end user, whose memory, threads, and connected accounts it uses. Pass `memory.resource` or `resourceId`; in a workflow step or a server route, the request context's end user is used. Use `await platform.getAgent(id)` for an existing agent; agents also have `details`, `update`, `delete`, and `listThreads`. `getAgent`, `listThreads`, and `listMessages` take an optional `{ signal }` to cancel the request.

### Agent configuration

`agent.configuration` reads and edits what the Platform stores for an agent, which can differ from what the agent runs: instructions can be ordered blocks that reference shared prompt blocks, and the agent runs their resolved text.

```ts
const agent = await platform.getAgent('agent_123');
const config = await agent.configuration.read();
// config.instructions: a string, or blocks such as { type: 'text', content } and
// { type: 'prompt_block_ref', id }. config.resolvedInstructions is what the agent runs.

const saved = await agent.configuration.update(config, { description: 'Answers billing questions.' });
// saved.config is read back from the Platform after the write.

const models = await agent.configuration.listModels();
const tools = await agent.configuration.listBuiltinTools();
const { skills } = await agent.configuration.listSkills({ page: 0 });
```

`update(baseline, changes)` sends only the fields that differ from `baseline`. Before writing it reads the stored agent again and throws `PlatformAgentConfigConflictError`, naming the fields, if any of the changed fields no longer match `baseline`. The Platform has no conditional write, so a change made between that read and the write can still be overwritten. Block kinds this SDK doesn't know are kept as stored. If the Platform returns only the resolved instructions, `instructionsReadOnly` is `true` and `update` refuses to change them, since saving the resolution would replace prompt-block references with their text. `connectionIds` are project-wide connections to attach; attached connections that are no longer usable stay in `connectionIds`, and `usableConnectionIds` lists the usable ones. Leaving `builtinTools` unset keeps the Platform's defaults; an empty array turns all built-in tools off.

After saving blocks, the agent installs the Platform's resolved text, not the blocks. If `agent.update()` publishes but reloading the agent's instructions or tools fails, it throws `PlatformAgentReloadError` (its `body` is the published agent); `agent.instructionsStale` is `true` and the agent keeps its last instructions until `agent.refreshInstructions()` succeeds. If `configuration.update()` writes but reading the configuration back fails, its error's `body` is `{ published: true, changed }`. In either case don't send the write again. `agent.update({ instructions })` also accepts blocks.

### Accounts owned by a user or an agent

`project.connect` manages project-wide connections. Accounts a signed-in user connected for themselves, and accounts a managed agent uses as itself, go through managed agents' connect routes instead:

```ts
const mine = project.getUserConnections();
const supportBot = project.getAgentConnections('agent_123');

const accounts = await supportBot.listConnections();
const { launchUrl, connectionId } = await supportBot.connect('github');
// Open launchUrl in a browser to sign in, then:
const { status } = await supportBot.getStatus(connectionId);
await supportBot.disconnect(connectionId);
```

Both need a signed-in Platform user's session; a project token has no user and gets an error saying so. An agent's accounts belong to the agent, so anyone who can manage it sees and manages them. Every request, and the launch link, names the agent. `launchUrl` is always on the same API and project's connect routes. `reconnect(connectionId)` starts a new connection for the same provider; disconnect the old one once the new one is active.

### Workstation assistant

`project.getAssistant(options)` returns a `WorkstationAssistant`: a local agent that answers questions about the project in plain language and makes changes only after you approve them. Its `agent` is a core `Agent` whose tools wrap this project handle — listing agents, reading agent configuration, traces, infrastructure resources, memory threads and messages, knowledge search, and datasets. Reads are paginated and bounded, and secrets, connection strings and URL tokens are redacted before anything reaches the model.

```ts
const assistant = project.getAssistant({
  confirm: async action => await askTheUser(action.description), // every change asks first
});
const run = await assistant.agent.stream('Which agents does this project have?');
```

Inference runs on the Mastra Gateway: `gatewayUrl` and `gatewayApiKey` fall back to `MASTRA_GATEWAY_URL` and `MASTRA_GATEWAY_API_KEY`, and a missing key throws `PlatformAssistantSetupError` instead of calling anything. `model` defaults to `openai/gpt-5-mini`. A change the `confirm` callback declines (or that throws) is reported back to the model as declined; nothing is written, and the run continues. The agent is named Operator.

Pass `coding`, a `WorkstationCodingHost`, to let Operator take coding tasks. It adds three tools: `start_coding_task` (guarded by `confirm`, with the task, an optional repository URL and whether the run may proceed without asking), `list_coding_runs` (read-only) and `stop_coding_task` (guarded). The host decides where and how the work runs; its results pass through the same redaction before reaching the model, and a host that throws reaches the model as a failure carrying the error's message. `assistant.gatewayUrl` and `assistant.modelId` expose the resolved Gateway so a host can run on the same one.

`create_agent` creates a managed agent (name, plain-text instructions, and optionally a description, Gateway model, connections, skills, built-in tools and code mode) after `confirm`, and returns its id. It refuses instructions that carry the `[redacted]` marker read tools leave in place of a secret.

Pass `resourceId`, the person the assistant acts for, to add fleet tools: `delegate_task` posts a task as a new turn in one of that person's threads with an agent (creating the thread when none is named) and `signal_agent` sends a signal through the agent's signals API, into one of that person's threads or into a run by `runId`. The signal is a `user-message` unless the model picks `reactive` (with a `tagName` such as `ci-result`), `notification` or `system-reminder`; it can carry attributes and be `transient`. `ifActive` (default `deliver`) and `ifIdle` (default `persist`; `wake` starts a turn) say what happens to a running or idle thread. Both go through `confirm` first.

Three read-only diagnosis tools are always on: `list_failing_runs` (failed traces and low-scored runs, optionally for one agent, in the last 24 hours unless widened), `inspect_failure` (one trace's failure path from the cause up, its slowest leaf spans, model calls, error logs and scores) and `compare_runs` (where a failing run first diverges from a passing one). Results are capped, and error text, logs and payloads pass through redaction before clipping, so a cut can't leave a credential half-masked. `read_agent_config` reports `instructionsEditable: false` when redaction or clipping altered the instructions the model saw, and `update_agent_config` refuses to write instructions back in that case.

### Background conversations

Use `agent.conversation` for remote background turns and thread subscriptions. These methods are separate from the inherited `Agent` execution APIs. Platform subscriptions require a signed user session; a project token alone isn't sufficient.

```ts
import { MastraPlatform } from '@mastra/platform';

const platform = new MastraPlatform();
const agent = await platform.getAgent('support');
const thread = { resourceId: 'user-1', threadId: 'thread-1' };
const subscription = await agent.conversation.subscribeToThread({
  ...thread,
  withInitialHistory: { perPage: 100 },
});
const observing = subscription.processDataStream({
  onChunk(chunk) {
    if (chunk.type === 'thread-run-status' && chunk.payload.status !== 'suspended') {
      subscription.unsubscribe();
    }
  },
});
try {
  await agent.conversation.sendMessage({ ...thread, message: 'Summarize the open support requests.' });
  await observing;
} finally {
  subscription.unsubscribe();
}
```

`subscribeToThread()` always includes run-status events and accepts the client SDK's history and reconnection options. `unsubscribe()` detaches the observer without canceling the run. Use `abortThread({ resourceId, threadId, expectedRunId })` to explicitly stop a known run. `listSuspendedRuns({ resourceId, threadId })` recovers pending approvals, and `sendToolApproval({ resourceId, threadId, toolCallId, approved })` approves or declines a tool call.

### Fleet operations: signals, schedules, skills, and sandbox SSH

Beyond one conversation, the project handle carries the fleet surface: delete agents, read the signal requests a thread is carrying, run agents on schedules, manage stored skills, and SSH into a sandbox.

```ts
// Lifecycle without a read-back.
await platform.deleteAgent('agent_123');

// Signal reads: what another agent asked this one, and which requests are due now.
const agent = await platform.getAgent('planner');
const { open, due } = await agent.listOpenRequests('thread-1', { resourceId: 'user-1' });
const events = await agent.listSignalActivity('thread-1', { resourceId: 'user-1' });
// Send a signal into a thread (the managed-agent client's signal API, scoped to this agent).
await agent.conversation.sendSignal({
  threadId: 'thread-1',
  resourceId: 'user-1',
  signal: { type: 'user-message', contents: 'Status?' },
  ifIdle: { behavior: 'persist' }, // 'wake' starts a run if the agent is idle
});

// Schedules: long-running participants. No public update route exists —
// lifecycle is pause/resume or delete-and-recreate.
const schedule = await platform.schedules.create({
  agentId: 'planner',
  cron: '0 9 * * 1',
  prompt: 'Compile the weekly status report.',
  name: 'weekly-report',
});
await platform.schedules.pause(schedule.id);
const triggers = await platform.schedules.listTriggers(schedule.id);

// Stored skills.
const skill = await platform.skills.create({
  name: 'Release notes',
  description: 'House style for release notes.',
  instructions: '# Release notes\n…',
});

// SSH into a sandbox: authorize one OpenSSH public key, get a WebSocket tunnel lease back.
const lease = await platform.sandboxes.createSshLease(sandboxId, { publicKey });
// lease.url + lease.headers (a credential — keep it out of logs), lease.user, lease.expiresAt.
// Connect with: ssh -o ProxyCommand='websocat --binary -H … <url>' <user>@<sandbox>
```

Signal reads parse the thread's stored messages with the same semantics the Managed Agents runtime writes: a request stays open until a reply, hand-off, or run-end marker closes it, and a request isn't _due_ while the agent is waiting on a younger request it sent itself. The parsers are exported as `signalRequestsIn(messages)` and `signalActivityIn(messages)` for callers that already hold the messages. Providers without SSH answer `ssh_unsupported` (501); sandboxes created from an image without the SSH bridge answer `ssh_unavailable` (409).

### Traces and logs

`getObservability()` returns a read-only client for the project's traces, spans, and logs. Traces are stored in the project's region: its production environment's region, otherwise its oldest environment's, and the US for a project without environments. The query service places projects in `us` or `eu`; if your endpoint map has an entry for the project's exact region (for example `apac`), that endpoint is used instead, as deploys with that region's endpoint export there; add it only when they do. A region code the Platform doesn't list is refused rather than placed in `us`. On the production Platform (`https://platform.mastra.ai`, the default API URL) the SDK uses the Platform's own query services, so no setup is needed. Against any other API, such as staging or a local Platform, map each region to its query service URL with `observabilityEndpoints` or the `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINTS` environment variable (a JSON object); either one also overrides the production defaults. The SDK never falls back to another region: a region without an endpoint throws `PlatformObservabilitySetupError` before any trace is requested.

```ts
import { MastraPlatform } from '@mastra/platform';

const platform = new MastraPlatform({
  observabilityEndpoints: { us: 'https://observability.example.com' },
});
const environments = await platform.environments.list();
const staging = environments.find(environment => environment.name === 'staging');
const observability = await platform.getObservability({ environmentId: staging?.id });

const { items, hasMore } = await observability.listTraces({ status: 'error', perPage: 25 });
const trace = await observability.getTrace(items[0]!.traceId);
const span = await observability.getSpan(trace.traceId, trace.spans[0]!.spanId);
const logs = await observability.listLogs({ traceId: trace.traceId });
const scores = await observability.listScores({ traceId: trace.traceId });
```

Every request carries the project and organization scope. `environmentId` only filters results by that environment; it never changes which region is queried. `listScores()` filters by `traceId`, `scorerId`, `entityName` (the scored agent's or workflow's name) and an `after`/`before` range, newest first. Pass `allEnvironments: true` to `listTraces()`, `listLogs()` or `listScores()` to include every environment and managed-agent runs with no environment, for example when looking up a run by `runId` or `threadId`. Endpoints must use HTTPS (plain HTTP is accepted only for loopback addresses), and redirects are rejected so credentials aren't sent elsewhere. Span inputs and outputs are application data and can contain sensitive values.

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

With a user-session token, `platform.listOrganizations()` lists the organizations the signed-in user belongs to, and `platform.withOrganization(orgId)` returns a new `MastraPlatform` scoped to one of them with the same credentials — the original handle is unchanged, and any default project does not carry over. `platform.organizationId` reads the scope a handle was built with.

```ts
const organizations = await platform.listOrganizations();
const eu = platform.withOrganization(organizations.find(org => org.name === 'Acme EU')!.id);
const projects = await eu.projects.list();
```

Knowledge, file systems, sandboxes and browser sessions accept organization API keys and project tokens, but not a person's CLI sign-in. `project.withAccessToken(key)` returns the same project and organization reading with another credential, so a tool signed in as a person can read them with an organization API key. The original handle is unchanged.

```ts
const keyed = project.withAccessToken(process.env.MASTRA_ORG_API_KEY!);
const files = await keyed.inspectFilesystem('fs_123');
```

`project.requestMcp(init)` sends one request to the Platform's hosted MCP server (`/v1/mcp`) with the client's credentials and organization, and returns the response unread, JSON or an event stream. A host can relay it to an MCP client that holds no credentials of its own; any `authorization` or `x-organization-id` header in `init` is replaced.

```ts
const response = await project.requestMcp({
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
});
```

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

### Inspecting resources

Sandboxes and browser sessions can be read one page at a time, newest first, instead of all at once. `listPage` takes a 1-based `page` and an optional `signal`, and returns the rows with `hasMore` (sandboxes also report `total` when the Platform does).

```ts
const { sandboxes, hasMore } = await project.sandboxes.listPage(production.id, { page: 1 });
const { browserSessions } = await project.browsers.listPage(production.id, { page: 2 });
```

`project.inspectFilesystem(filesystemId)` reads a ready file system without writing to it or downloading whole files. It checks that the file system belongs to the project and is ready, then reads through the workspace proxy with the project's credentials, never through the record's `endpoint`.

```ts
const files = await project.inspectFilesystem('bucket_123');

const page = await files.listDirectory({ path: '/logs/', limit: 100 });
// page.entries: { name, path, type: 'file' | 'directory', size?, modifiedAt? }
const next = page.hasMore ? await files.listDirectory({ path: '/logs/', cursor: page.nextCursor }) : undefined;

const preview = await files.readPreview({ path: '/logs/app.log' });
// preview.kind: 'text' | 'binary' | 'empty'; preview.text is set for text
// preview.truncated is true when the file goes on past preview.bytesRead
```

Directory pages hold up to 1,000 entries (100 by default). A preview reads at most `maxBytes`, 64 KiB by default and 256 KiB at most: it asks for a byte range and stops reading at the limit even if the server sends more. A text preview never ends in the middle of a character. Paths are absolute, use `/`, and cannot contain `.` or `..` segments. Both methods accept a `signal` to cancel the read.

### Reading Knowledge and Memory

`project.getKnowledgeInspection({ instanceId })` reads a Knowledge instance the way the Platform's explorer does, without writing: the page tree, a page with its notes and provenance, search, the activity log, and importers with their imported pages, runs, per-page changes and diffs. It checks that the instance belongs to the project before reading anything. Lists are read a page at a time with `cursor` and `limit` and return `nextCursor` (`null` at the end). Dates are ISO strings.

```ts
const knowledge = project.getKnowledgeInspection({ instanceId: 'kn_123' });

const roots = await knowledge.tree();
const children = await knowledge.tree({ parentId: roots.pages[0]!.id, limit: 25 });
const page = await knowledge.page(children.pages[0]!.id);
// page.page.body, page.notes[].provenance.author, page.notes[].provenance.sourceThreadId

const hits = await knowledge.search('refund', { limit: 20 });
// hits[]: { type: 'page', page } | { type: 'note', note, page }

const [importer] = await knowledge.listImporters();
const runs = await knowledge.listRuns(importer!.id, { limit: 20 });
const changes = await knowledge.runChanges(importer!.id, runs.items[0]!.id, { limit: 100 });
// changes.changes[], changes.nextCursor (pass back as `after`), changes.done
const diff = await knowledge.runDiff(importer!.id, runs.items[0]!.id, changes.changes[0]!.address);
```

Change feeds page with `after` instead of `cursor`; `done` is true once the run has finished and nothing is left. Importers are listed without their settings or credentials. Search is a lexical match over page names, descriptions, bodies and notes. Every method accepts a `signal`; failed reads throw `KnowledgeRequestError` with the HTTP `status`.

`project.inspectMemory(instanceId)` reads a Memory instance's threads and messages through the Platform's read-only explorer, a page at a time:

```ts
const memory = project.inspectMemory('mem_123');
const { threads, hasMore } = await memory.listThreads({ resourceId: 'user-1', page: 0, perPage: 20 });
const { messages } = await memory.listMessages(threads[0]!.id, { order: 'asc', perPage: 50 });
// messages[]: { id, role, content, parts, type?, metadata?, createdAt }
```

Pages start at 0 and hold 1 to 200 rows. The instance must be the project's and ready: otherwise the read fails with 404 or 409. `project.getAgentMemoryInstanceId()` returns the instance managed agents store their conversations in, or `undefined` before it exists. A managed agent reads its own observational memory and memory configuration:

```ts
const agent = await project.getAgent('support');
const { config } = await agent.readMemoryConfig();
const { record, history } = await agent.readObservationalMemory({ resourceId: 'user-1', threadId: 'thread_1' });
```

Platform Memory doesn't keep working memory, so there is nothing to read for it.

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

Experiments are driven by your code: create one, run each item however you like, submit its result with any scores, and finalize it. Results and scores show in Studio.

```ts
const project = new MastraProject({ accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN });

const dataset = await project.datasets.create({ name: 'Billing questions' });
await dataset.addItems({ items: [{ input: 'Where is my invoice?', groundTruth: 'Billing > Invoices' }] });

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

Compare two to ten experiments of one dataset with `project.datasets.compareExperiments`. Each item comes back with every experiment's output and scores, the first experiment as the baseline unless `baselineId` names another. Studio's Experiments page compares them too.

```ts
const { baselineId, items } = await project.datasets.compareExperiments({ experimentIds: [baseline, candidate] });
```

The project needs managed agents set up (`project.setupAgents()`), since its datasets live in their database, and observability on to store scores. The token needs `datasets:write` and `experiments:write`; comparing only needs `experiments:read`. Some core options aren't available and throw a `MastraPlatformError` (status 400, with `body.code` naming the refusal) instead of being ignored:

- The Platform assigns dataset IDs, so `create` takes no `id`.
- Experiments created from code have no target, so `createExperiment` takes no `targetType`, `targetId`, or `scorers`. Record what ran in `metadata` or `provenance`.
- `startExperiment`, `startExperimentAsync`, and `runExperimentItem` aren't supported, and neither are the tenancy options (`organizationId`, `projectId`).

Errors the Platform answers with also throw `MastraPlatformError`, carrying its status and body. As with `mastra.datasets`, `get` throws core's `DATASET_NOT_FOUND` for a missing dataset, and `getItem` and `getExperiment` return `null`.

#### Storage for your own Mastra

`project.getDatasetsStorage()` and `project.getExperimentsStorage()` return core's datasets and experiments storage domains, stored in the project. Add both to a composite store, and your app's datasets manager, `startExperiment`, and Studio work as with a local store, while the rows live in the project:

```ts
const project = new MastraProject();

export const mastra = new Mastra({
  storage: new MastraCompositeStore({
    id: 'storage',
    default: new LibSQLStore({ id: 'local', url: 'file:./mastra.db' }),
    domains: { datasets: project.getDatasetsStorage(), experiments: project.getExperimentsStorage() },
  }),
});
```

Always add both: experiment rows reference dataset ids and versions.

Platform failures throw `PlatformDatasetsStorageError`, a `MastraError` with `operation`, `status`, and `retrySafe`. Calls are retried only when that can't duplicate a write; other writes are sent once, and when their outcome is unknown the error says they may have been applied. `batchInsertItems` sends large imports in chunks of up to 500 items or 4 MiB, each creating one dataset version; a failure after the first chunk throws `PlatformDatasetsStorageBatchError` with how many items are saved. Re-running a failed import is safe only when every item has an `externalId`.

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
- `instanceId` and `apiUrl` come from options or `MASTRA_KNOWLEDGE_INSTANCE_ID` and `MASTRA_KNOWLEDGE_API_URL`; `apiUrl` defaults to `https://knowledge-api.mastra.ai`. The service derives the authorized project from the instance and credential.
- With a `projectId` (always set by `project.getKnowledge()`), the first request reads `GET {apiUrl}/v1/knowledge/{instanceId}` and refuses the instance unless its `projectId` matches, before any page is read. A credential that can reach two projects can't read one project's instance through the other's handle. A failed check isn't cached: the next request checks again.
- Every request, including that check, goes through the `fetch` option (a project's configured `fetch` when it comes from `project.getKnowledge()`) and refuses redirects, so the bearer token is never sent to a redirect target.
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
