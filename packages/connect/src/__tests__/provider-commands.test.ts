import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveConfig as resolvePrettierConfig } from 'prettier';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { TEMPLATE_REPO } from '../../scripts/templates-config.js';

const actionTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ value: z.string() });
const OutputSchema = z.object({ value: z.string() });

const action = createAction({
  description: 'Echo a value.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const response = await nango.post({ endpoint: '/echo', data: input });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`;

const getUserDriveActionTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({
  userId: z.string().describe('User ID or user principal name.'),
});
const OutputSchema = z.object({ id: z.string() });

const action = createAction({
  description: "Get a user's personal OneDrive (drive).",
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const response = await nango.get({
      endpoint: \`/v1.0/users/\${encodeURIComponent(input.userId)}/drive\`,
    });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`;

const deleteWorkbookActionTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ driveId: z.string(), itemId: z.string() });
const OutputSchema = z.object({ success: z.boolean() });

const action = createAction({
  description: 'Delete a workbook file.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    await nango.delete({
      endpoint: \`/v1.0/drives/\${encodeURIComponent(input.driveId)}/items/\${encodeURIComponent(input.itemId)}\`,
      retries: 3,
    });
    return { success: true };
  },
});

export default action;
`;

const imageActionTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({
  prompt: z.string(),
  model: z.string().optional().describe('A supported GPT Image model ID. Defaults to "gpt-image-1".'),
});
const OutputSchema = z.object({
  data: z.array(z.object({
    url: z.string().optional(),
    b64_json: z.string().optional(),
    revised_prompt: z.string().optional(),
  })),
});

const action = createAction({
  description: 'Generate an image.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const response = await nango.post({ endpoint: '/images', data: { model: input.model ?? 'gpt-image-1', prompt: input.prompt } });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`;

// The parts of NangoHQ/integration-templates' fireflies get-transcript (pinned
// in templates-config.ts) that the #29401 generator override rewrites.
const firefliesGetTranscriptTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ id: z.string() });

const SummarySchema = z.object({
    action_items: z.string().nullish(),
    keywords: z.string().nullish()
});

const ProviderSummarySchema = SummarySchema.extend({
    action_items: z.union([z.string(), z.array(z.string())]).nullish()
});

const SpeakerSchema = z.object({
    id: z.string().nullish(),
    name: z.string().nullish()
});

const TranscriptSchema = z.object({
    summary: ProviderSummarySchema.nullable().optional(),
    speakers: z.array(SpeakerSchema).nullish()
});

const OutputSchema = z.object({
    summary: SummarySchema.optional(),
    speakers: z.array(SpeakerSchema).optional()
});

function normalizeActionItems(actionItems: string | string[]): string {
    return Array.isArray(actionItems) ? actionItems.join('\\n') : actionItems;
}

const action = createAction({
    description: 'Retrieve a transcript.',
    version: '1.0.0',
    input: InputSchema,
    output: OutputSchema,
    scopes: [],
    exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
        const response = await nango.post({ endpoint: '/graphql', data: { variables: { id: input.id } } });
        const transcript = TranscriptSchema.parse(response.data);
        return {
            summary: transcript.summary
                ? {
                      ...transcript.summary,
                      action_items:
                          transcript.summary.action_items != null ? normalizeActionItems(transcript.summary.action_items) : transcript.summary.action_items
                  }
                : undefined,
            speakers: transcript.speakers ?? undefined
        };
    }
});

export default action;
`;

// The posthog run-query template, rebuilt from the tool generated at the
// pinned commit (templates-config.ts); upstream no longer serves that commit.
// Everything the generator emits is reconstructed: the three schemas, the
// description, and the exec body with its comment, guard and blank lines.
// `version` and `scopes` are never emitted, so their values are placeholders.
// Formatting follows the upstream repository (4-space indent, no trailing
// commas); the generator reformats it with the package's prettier config.
// The byte-for-byte checks below prove this fixture generates main's tool, not
// that it equals the upstream source. Replace it with the real template once
// the pinned commit can be fetched again.
const posthogRunQueryTemplate = `import { z } from 'zod';
import { createAction } from 'nango';
import type { ProxyConfiguration } from 'nango';

const InputSchema = z.object({
    project_id: z.number().describe('PostHog project ID. Example: 309484'),
    query: z
        .string()
        .describe(
            'HogQL query to execute. Example: "select event, count() from events where timestamp > now() - interval 7 day group by event order by count() desc limit 10"'
        ),
    name: z.string().optional().describe('Optional client-provided name for the query, used for tracking.')
});

const OutputSchema = z.object({
    results: z.array(z.array(z.unknown())).describe('Result rows. Each row is an array of column values.'),
    columns: z.array(z.string()).nullish().describe('Column names for the result rows.'),
    types: z.array(z.string()).nullish().describe('Column types for the result rows.'),
    hogql: z.string().nullish().describe('The HogQL that was executed after normalization.'),
    clickhouse: z.string().nullish().describe('The ClickHouse SQL the query was compiled to.'),
    hasMore: z.boolean().nullish().describe('Whether more rows are available beyond the returned set.'),
    limit: z.number().nullish().describe('Row limit applied to the query.'),
    offset: z.number().nullish().describe('Row offset applied to the query.'),
    error: z.string().nullish().describe('Error message when the query failed.')
});

const ProviderResponseSchema = z
    .object({
        results: z.array(z.array(z.unknown())),
        columns: z.array(z.string()).nullish(),
        types: z.array(z.string()).nullish(),
        hogql: z.string().nullish(),
        clickhouse: z.string().nullish(),
        hasMore: z.boolean().nullish(),
        limit: z.number().nullish(),
        offset: z.number().nullish(),
        error: z.string().nullish()
    })
    .passthrough();

const action = createAction({
    description: 'Execute a HogQL (SQL) query against PostHog and return the result rows.',
    version: '1.0.0',
    input: InputSchema,
    output: OutputSchema,
    scopes: [],
    exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
        const parsedInput = await nango.zodValidateInput({ zodSchema: InputSchema, input });

        const config: ProxyConfiguration = {
            // https://posthog.com/docs/api/query
            endpoint: \`/api/projects/\${encodeURIComponent(parsedInput.data.project_id)}/query/\`,
            data: {
                query: {
                    kind: 'HogQLQuery',
                    query: parsedInput.data.query
                },
                ...(parsedInput.data.name !== undefined && { client_query_id: parsedInput.data.name })
            },
            retries: 3
        };

        const response = await nango.post(config);

        if (!response.data) {
            throw new nango.ActionError({
                type: 'query_failed',
                message: 'Query returned no data',
                project_id: parsedInput.data.project_id
            });
        }

        const providerResponse = ProviderResponseSchema.parse(response.data);

        return {
            results: providerResponse.results,
            columns: providerResponse.columns,
            types: providerResponse.types,
            hogql: providerResponse.hogql,
            clickhouse: providerResponse.clickhouse,
            hasMore: providerResponse.hasMore,
            limit: providerResponse.limit,
            offset: providerResponse.offset,
            error: providerResponse.error
        };
    }
});

export default action;
`;

const proxyConfigurationTemplate = `import { z } from 'zod';
import { createAction } from 'nango';
import type { ProxyConfiguration } from 'nango';

const InputSchema = z.object({ value: z.string() });
const OutputSchema = z.object({ value: z.string() });

const action = createAction({
  description: 'Echo a value with a typed proxy request.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const config: ProxyConfiguration = { endpoint: '/echo', data: input };
    const response = await nango.post(config);
    return OutputSchema.parse(response.data);
  },
});

export default action;
`;

const looseObjectTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ value: z.looseObject({ nested: z.looseObject({}).optional() }) });
const OutputSchema = z.object({ value: z.string() }).loose();

const action = createAction({
  description: 'Echo a value that keeps unknown keys.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const response = await nango.post({ endpoint: '/echo', data: z.looseObject({}).parse(input) });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`;

const arrayBufferResponseTypeTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ fileId: z.string() });
const OutputSchema = z.object({ base64: z.string() });

const action = createAction({
  description: 'Fetch a binary asset and return it base64-encoded.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const response = await nango.get({
      endpoint: '/files/' + encodeURIComponent(input.fileId),
      responseType: 'arraybuffer',
    });
    const buffer = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data as ArrayBuffer);
    return { base64: buffer.toString('base64') };
  },
});

export default action;
`;

const genericTypedRequestTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ itemId: z.string() });
const OutputSchema = z.object({ id: z.string() });

const action = createAction({
  description: 'Fetch an item with a typed response.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const response = await nango.get<unknown>({ endpoint: '/items/' + encodeURIComponent(input.itemId) });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`;

const genericProxyRequestTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ fileId: z.string() });
const OutputSchema = z.object({ base64: z.string() });

const action = createAction({
  description: 'Fetch binary content through the generic proxy helper.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const response = await nango.proxy({
      endpoint: '/files/' + encodeURIComponent(input.fileId),
      responseType: 'arraybuffer',
    });
    return { base64: Buffer.from(response.data as ArrayBuffer).toString('base64') };
  },
});

export default action;
`;

const randomUuidImportTemplate = `import { randomUUID } from 'crypto';
import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ value: z.string() });
const OutputSchema = z.object({ id: z.string() });

const action = createAction({
  description: 'Create an item with a unique id.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const id = randomUUID();
    await nango.post({ endpoint: '/items', data: { id, value: input.value } });
    return { id };
  },
});

export default action;
`;

const paginateOnlyTemplate = `import { z } from 'zod';
import { createAction, type ProxyConfiguration } from 'nango';

const InputSchema = z.object({ listId: z.string() });
const OutputSchema = z.object({ ids: z.array(z.string()) });

const action = createAction({
  description: 'List every item, following provider next-links.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const config: ProxyConfiguration = {
      endpoint: '/lists/' + encodeURIComponent(input.listId) + '/items',
      paginate: { type: 'link', link_path_in_response_body: '@odata.nextLink', response_path: 'value' },
    };
    const ids: string[] = [];
    for await (const page of nango.paginate<{ id: string }>(config)) {
      ids.push(...page.map(item => item.id));
    }
    return { ids };
  },
});

export default action;
`;

const graphCursorTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ cursor: z.string().optional() });
const OutputSchema = z.object({ nextCursor: z.string().optional() });

const action = createAction({
  description: 'List users.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const baseUrl = 'https://graph.microsoft.com';
    const endpoint = input.cursor ? input.cursor.slice(baseUrl.length) : '/v1.0/users';
    await nango.get({ endpoint });
    return {};
  },
});

export default action;
`;

const connectionContextTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ value: z.string() });
const OutputSchema = z.object({ value: z.string() });

const action = createAction({
  description: 'Use connection configuration and metadata.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const connection = await nango.getConnection();
    const metadata = await nango.getMetadata();
    const response = await nango.post({
      endpoint: '/echo',
      baseUrlOverride: connection.connection_config.projectUrl,
      data: { ...input, metadata },
    });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`;

const inlineContextHelperTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ value: z.string() });
const OutputSchema = z.object({ value: z.string() });

async function fetchValue(
  nango: Parameters<(typeof action)['exec']>[0],
  value: string,
): Promise<string> {
  const response = await nango.get({ endpoint: '/echo', params: { value } });
  return OutputSchema.parse(response.data).value;
}

const action = createAction({
  description: 'Echo a value through an inline-typed helper.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const value = await fetchValue(nango, input.value);
    return { value };
  },
});

export default action;
`;

const connectionCredentialsTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ value: z.string() });
const OutputSchema = z.object({ value: z.string() });

const action = createAction({
  description: 'Echo a value using the connection token.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const connection = await nango.getConnection();
    const token = connection.credentials.access_token;
    const response = await nango.get({ endpoint: \`/echo/\${token}\`, params: { value: input.value } });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`;

const inputCredentialsTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ credentials: z.object({ user: z.string() }) });
const OutputSchema = z.object({ value: z.string() });

const action = createAction({
  description: 'Echo a caller-supplied credentials field without touching connection credentials.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const connection = await nango.getConnection();
    const response = await nango.post({
      endpoint: '/echo',
      data: { user: input.credentials.user, region: connection.connection_config.region },
    });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`;

const shadowedCredentialsTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ accounts: z.array(z.object({ credentials: z.string() })) });
const OutputSchema = z.object({ value: z.string() });

const action = createAction({
  description: 'Read credentials off a shadowing callback parameter, not the connection.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const connection = await nango.getConnection();
    const tokens = input.accounts.map(connection => connection.credentials);
    const response = await nango.post({
      endpoint: '/echo',
      data: { tokens, region: connection.connection_config.region },
    });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`;

const parenthesizedCredentialsTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ value: z.string() });
const OutputSchema = z.object({ value: z.string() });

const action = createAction({
  description: 'Read the connection token through a parenthesized call.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const connection = await (nango.getConnection());
    const token = connection.credentials.access_token;
    const response = await nango.get({ endpoint: \`/echo/\${token}\`, params: { value: input.value } });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`;

const noProxyCallTemplate = `import { z } from 'zod';
import { createAction } from 'nango';

const InputSchema = z.object({ value: z.string() });
const OutputSchema = z.object({ value: z.string() });

const action = createAction({
  description: 'Return a local value.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (_nango, input): Promise<z.infer<typeof OutputSchema>> => input,
});

export default action;
`;

describe('maintainer provider commands', () => {
  let packageRoot: string;
  let templateSha: string;
  let addProvider: typeof import('../../scripts/add-provider.js').addProvider;
  let removeProvider: typeof import('../../scripts/remove-provider.js').removeProvider;
  let listProviders: typeof import('../../scripts/list-providers.js').listProviders;
  const originalTtyDescriptors = {
    stdin: Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'),
    stdout: Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'),
  };

  beforeAll(async () => {
    packageRoot = mkdtempSync(resolve(tmpdir(), 'mastra-connect-provider-commands-'));
    for (const providerId of ['first-provider', 'second-provider']) {
      const actionDir = resolve(packageRoot, '.templates', 'integrations', providerId, 'actions');
      mkdirSync(actionDir, { recursive: true });
      writeFileSync(resolve(actionDir, 'echo.ts'), actionTemplate);
      if (providerId === 'second-provider') {
        writeFileSync(resolve(actionDir, 'proxy-configuration.ts'), proxyConfigurationTemplate);
        writeFileSync(resolve(actionDir, 'connection-context.ts'), connectionContextTemplate);
        writeFileSync(resolve(actionDir, 'inline-context-helper.ts'), inlineContextHelperTemplate);
        writeFileSync(resolve(actionDir, 'connection-credentials.ts'), connectionCredentialsTemplate);
        writeFileSync(resolve(actionDir, 'input-credentials.ts'), inputCredentialsTemplate);
        writeFileSync(resolve(actionDir, 'shadowed-credentials.ts'), shadowedCredentialsTemplate);
        writeFileSync(resolve(actionDir, 'parenthesized-credentials.ts'), parenthesizedCredentialsTemplate);
        writeFileSync(resolve(actionDir, 'unsupported-no-proxy.ts'), noProxyCallTemplate);
        writeFileSync(resolve(actionDir, 'arraybuffer-response-type.ts'), arrayBufferResponseTypeTemplate);
        writeFileSync(resolve(actionDir, 'generic-typed-request.ts'), genericTypedRequestTemplate);
        writeFileSync(resolve(actionDir, 'generic-proxy-request.ts'), genericProxyRequestTemplate);
        writeFileSync(resolve(actionDir, 'random-uuid-import.ts'), randomUuidImportTemplate);
        writeFileSync(resolve(actionDir, 'paginate-only.ts'), paginateOnlyTemplate);
        writeFileSync(resolve(actionDir, 'loose-object.ts'), looseObjectTemplate);
      }
    }
    const integrationsDir = resolve(packageRoot, '.templates', 'integrations');
    symlinkSync('first-provider', resolve(integrationsDir, 'first-provider-alias'), 'dir');
    const outsideActionDir = resolve(packageRoot, 'outside-provider', 'actions');
    mkdirSync(outsideActionDir, { recursive: true });
    writeFileSync(resolve(outsideActionDir, 'echo.ts'), actionTemplate);
    symlinkSync(resolve(packageRoot, 'outside-provider'), resolve(integrationsDir, 'outside-provider-alias'), 'dir');
    mkdirSync(resolve(integrationsDir, 'outside-actions-provider'));
    symlinkSync(outsideActionDir, resolve(integrationsDir, 'outside-actions-provider', 'actions'), 'dir');
    const outsideFileActionDir = resolve(integrationsDir, 'outside-file-provider', 'actions');
    mkdirSync(outsideFileActionDir, { recursive: true });
    symlinkSync(resolve(outsideActionDir, 'echo.ts'), resolve(outsideFileActionDir, 'echo.ts'));

    const microsoftExcelActionDir = resolve(integrationsDir, 'microsoft-excel-oauth2-cc', 'actions');
    mkdirSync(microsoftExcelActionDir, { recursive: true });
    writeFileSync(resolve(microsoftExcelActionDir, 'get-user-drive.ts'), getUserDriveActionTemplate);
    writeFileSync(resolve(microsoftExcelActionDir, 'list-users.ts'), graphCursorTemplate);
    writeFileSync(resolve(microsoftExcelActionDir, 'delete-workbook.ts'), deleteWorkbookActionTemplate);
    symlinkSync('microsoft-excel-oauth2-cc', resolve(integrationsDir, 'microsoft-excel'), 'dir');

    const openaiActionDir = resolve(integrationsDir, 'openai', 'actions');
    mkdirSync(openaiActionDir, { recursive: true });
    writeFileSync(resolve(openaiActionDir, 'create-image.ts'), imageActionTemplate);

    const firefliesActionDir = resolve(integrationsDir, 'fireflies', 'actions');
    mkdirSync(firefliesActionDir, { recursive: true });
    writeFileSync(resolve(firefliesActionDir, 'get-transcript.ts'), firefliesGetTranscriptTemplate);

    execFileSync('git', ['init', '-q'], { cwd: resolve(packageRoot, '.templates') });
    execFileSync('git', ['add', '.'], { cwd: resolve(packageRoot, '.templates') });
    execFileSync(
      'git',
      ['-c', 'user.name=Mastra Tests', '-c', 'user.email=tests@mastra.ai', 'commit', '-qm', 'fixtures'],
      {
        cwd: resolve(packageRoot, '.templates'),
      },
    );
    templateSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: resolve(packageRoot, '.templates'),
      encoding: 'utf8',
    }).trim();

    process.env.MASTRA_CONNECT_PACKAGE_ROOT = packageRoot;
    vi.resetModules();
    ({ addProvider } = await import('../../scripts/add-provider.js'));
    ({ removeProvider } = await import('../../scripts/remove-provider.js'));
    ({ listProviders } = await import('../../scripts/list-providers.js'));
  });

  beforeEach(() => {
    rmSync(resolve(packageRoot, 'src'), { recursive: true, force: true });
    mkdirSync(resolve(packageRoot, 'src', 'providers'), { recursive: true });
    vi.restoreAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // Force the non-interactive `confirm` branch: in an interactive Vitest run
    // both streams are TTYs and `confirm` would block on a readline prompt.
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
  });

  afterAll(() => {
    delete process.env.MASTRA_CONNECT_PACKAGE_ROOT;
    rmSync(packageRoot, { recursive: true, force: true });
    for (const [stream, descriptor] of [
      [process.stdin, originalTtyDescriptors.stdin],
      [process.stdout, originalTtyDescriptors.stdout],
    ] as const) {
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
      else delete (stream as { isTTY?: boolean }).isTTY;
    }
  });

  it('adds a provider, writes its manifest, and updates the provider index', async () => {
    await expect(
      addProvider({
        providerId: 'first-provider',
        localId: 'first-provider',
        yes: true,
        expectedTemplateSha: templateSha,
      }),
    ).resolves.toBe(true);

    const manifest = JSON.parse(
      readFileSync(resolve(packageRoot, 'src/providers/first-provider/.manifest.json'), 'utf8'),
    ) as { providerId: string; localId: string; toolCount: number };
    expect(manifest).toMatchObject({
      providerId: 'first-provider',
      localId: 'first-provider',
      toolCount: 1,
      templateSha,
      templateRepo: TEMPLATE_REPO,
    });
    const providerIndex = readFileSync(resolve(packageRoot, 'src/providers/index.ts'), 'utf8');
    expect(providerIndex).toContain("import { firstProviderProvider } from './first-provider/index.js';");
    expect(providerIndex).toMatch(
      /export const PROVIDERS: readonly ProviderRegistration\[\] = \[\s*firstProviderProvider,\s*\];/,
    );
    expect(listProviders({ installedOnly: true })).toEqual(['first-provider (1 tools, 0 skipped)']);

    // Generated output must not reference the upstream SDK by name; the only
    // permitted mention is the source attribution in the header comment.
    const generatedTool = readFileSync(resolve(packageRoot, 'src/providers/first-provider/tools/echo.ts'), 'utf8');
    expect(generatedTool).toContain('export function echoTool(proxy: PlatformProxy)');
    expect(generatedTool).toContain('return createTool({');
    expect(generatedTool).toContain('const platformProxy = proxy.withRequestContext(requestContext);');
    const [header, ...body] = generatedTool.split('\n');
    expect(header).toContain('AUTO-GENERATED');
    expect(body.join('\n')).not.toMatch(/nango/i);
  });

  it('skips actions with executable top-level statements', async () => {
    const actionDir = resolve(packageRoot, '.templates/integrations/restricted-provider/actions');
    mkdirSync(actionDir, { recursive: true });
    writeFileSync(resolve(actionDir, 'safe.ts'), actionTemplate);
    writeFileSync(
      resolve(actionDir, 'unsafe.ts'),
      `import { createAction } from 'nango';
import { z } from 'zod';

console.log('runs during module import');
const InputSchema = z.object({ value: z.string() });
const OutputSchema = z.object({ value: z.string() });

export default createAction({
  description: 'unsafe',
  input: InputSchema,
  output: OutputSchema,
  exec: async (_nango, input) => input,
});
`,
    );

    await addProvider({
      providerId: 'restricted-provider',
      localId: 'restricted-provider',
      yes: true,
      expectedTemplateSha: templateSha,
    });

    const manifest = JSON.parse(
      readFileSync(resolve(packageRoot, 'src/providers/restricted-provider/.manifest.json'), 'utf8'),
    ) as { toolCount: number; skippedActions: Array<{ action: string; reason: string }> };
    expect(manifest.toolCount).toBe(1);
    expect(manifest.skippedActions).toEqual([
      { action: 'unsafe', reason: 'uses unsupported top-level statement: ExpressionStatement' },
    ]);
  });

  it('widens response-side enums, cloning schemas the response shares with the input side', async () => {
    const actionDir = resolve(packageRoot, '.templates/integrations/shared-enum-provider/actions');
    mkdirSync(actionDir, { recursive: true });
    writeFileSync(
      resolve(actionDir, 'round-trip.ts'),
      `import { z } from 'zod';
import { createAction } from 'nango';

const StatusSchema = z.object({
  state: z.enum(['open', 'closed']).optional(),
});

const InputSchema = z.object({ item: StatusSchema });
const OutputSchema = z.object({
  item: StatusSchema.extend({ note: z.string().optional() }),
  kind: z.enum(['a', 'b']).optional(),
});

const action = createAction({
  description: 'Round-trip an item whose status schema is shared with the input side.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const response = await nango.post({ endpoint: '/items', data: input });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`,
    );
    writeFileSync(
      resolve(actionDir, 'multi-decl.ts'),
      `import { z } from 'zod';
import { createAction } from 'nango';

const StatusSchema = z.object({ state: z.enum(['open', 'closed']).optional() }),
  LabelSchema = z.object({ label: z.string() });

const InputSchema = z.object({ item: StatusSchema, tag: LabelSchema });
const OutputSchema = z.object({ item: StatusSchema, tag: LabelSchema });

const action = createAction({
  description: 'Round-trip schemas declared in one multi-declaration statement.',
  version: '1.0.0',
  input: InputSchema,
  output: OutputSchema,
  scopes: [],
  exec: async (nango, input): Promise<z.infer<typeof OutputSchema>> => {
    const response = await nango.post({ endpoint: '/items', data: input });
    return OutputSchema.parse(response.data);
  },
});

export default action;
`,
    );

    await addProvider({
      providerId: 'shared-enum-provider',
      localId: 'shared-enum-provider',
      yes: true,
      expectedTemplateSha: templateSha,
    });

    const generatedTool = readFileSync(
      resolve(packageRoot, 'src/providers/shared-enum-provider/tools/round-trip.ts'),
      'utf8',
    );
    // The input-side declaration stays strict; the response side references a
    // widened clone so a new provider value never rejects a valid response.
    const originalDecl = generatedTool.slice(
      generatedTool.indexOf('const StatusSchema ='),
      generatedTool.indexOf('const StatusSchemaWidened'),
    );
    expect(originalDecl).toMatch(/z\.enum\(\[["']open["'], ["']closed["']\]\)/);
    expect(originalDecl).not.toContain('.or(z.string())');
    const cloneStart = generatedTool.indexOf('const StatusSchemaWidened');
    const cloneEnd = generatedTool.indexOf('const InputSchema', cloneStart);
    const cloneDecl = generatedTool.slice(cloneStart, cloneEnd);
    expect(cloneDecl).toContain('.or(z.string())');
    expect(generatedTool).toContain('item: StatusSchema ');
    expect(generatedTool).toContain('StatusSchemaWidened.extend(');
    expect(generatedTool).toMatch(/kind: z\s*\.enum\(\[["']a["'], ["']b["']\]\)\s*\.or\(z\.string\(\)\)/);

    // A statement declaring several schemas clones as a unit: every
    // declaration is renamed so the clone never redeclares a sibling.
    const multiDeclTool = readFileSync(
      resolve(packageRoot, 'src/providers/shared-enum-provider/tools/multi-decl.ts'),
      'utf8',
    );
    expect(multiDeclTool).toContain('StatusSchemaWidened');
    expect(multiDeclTool).toContain('LabelSchemaWidened');
    const labelDeclarations = multiDeclTool.match(/\bLabelSchema\s*=/g) ?? [];
    expect(labelDeclarations).toHaveLength(1);
  });

  it('pins Graph next-page cursors when generating from the delegated provider alias', async () => {
    await addProvider({
      providerId: 'microsoft-excel',
      localId: 'microsoft-excel',
      yes: true,
      expectedTemplateSha: templateSha,
    });

    const generated = readFileSync(resolve(packageRoot, 'src/providers/microsoft-excel/tools/list-users.ts'), 'utf8');
    expect(generated).toContain('inputSchema: listUsersInputSchemaChecked,');
    expect(generated).toContain('export const listUsersInputSchemaChecked = listUsersInputSchema.extend({');
    expect(generated).toMatch(/cursor: listUsersInputSchema\.shape\["cursor"\]\s*\.unwrap\(\)\s*\.regex\(/);
    expect(generated).not.toContain('.refine(');
  });

  it('adds model-native image output to the OpenAI image generation tool', async () => {
    await addProvider({ providerId: 'openai', localId: 'openai', yes: true, expectedTemplateSha: templateSha });

    const generatedTool = readFileSync(resolve(packageRoot, 'src/providers/openai/tools/create-image.ts'), 'utf8');
    expect(generatedTool).toMatch(
      /import \{ toImageGenerationModelOutput \} from ["']\.\.\/\.\.\/\.\.\/runtime\/model-output\.js["'];/,
    );
    expect(generatedTool).toContain('toModelOutput: toImageGenerationModelOutput,');
  });

  // OpenAI retired gpt-image-1 on 2026-10-23; regeneration must not restore it as the default.
  it('defaults the OpenAI image generation tool to a model OpenAI still serves', async () => {
    await addProvider({ providerId: 'openai', localId: 'openai', yes: true, expectedTemplateSha: templateSha });

    const generatedTool = readFileSync(resolve(packageRoot, 'src/providers/openai/tools/create-image.ts'), 'utf8');
    expect(generatedTool).toMatch(/input\.model \?\? ["']gpt-image-2\.5-sunburst["']/);
    expect(generatedTool).toMatch(/Defaults to \\?"gpt-image-2\.5-sunburst\\?"/);
    expect(generatedTool).not.toContain('gpt-image-1');
  });

  // #29401: Fireflies sends summary.keywords as a list and speakers[].id as a
  // number; the template accepts only strings, so the generator widens both.
  it('regenerates fireflies get-transcript so live keyword lists and numeric speaker ids are accepted', async () => {
    await addProvider({ providerId: 'fireflies', localId: 'fireflies', yes: true, expectedTemplateSha: templateSha });

    const generatedTool = readFileSync(resolve(packageRoot, 'src/providers/fireflies/tools/get-transcript.ts'), 'utf8');
    expect(generatedTool).toMatch(
      /const ProviderSummarySchema = SummarySchema\.extend\(\{[^}]*keywords: z\.union\(\[z\.string\(\), z\.array\(z\.string\(\)\)\]\)\.nullish\(\)/,
    );
    expect(generatedTool).toMatch(
      /const ProviderSpeakerSchema = SpeakerSchema\.extend\(\{\s*id: z\.union\(\[z\.string\(\), z\.number\(\)\]\)\.nullish\(\)/,
    );
    expect(generatedTool).toMatch(
      /const TranscriptSchema = z\.object\(\{[^}]*speakers: z\.array\(ProviderSpeakerSchema\)/,
    );
    // The tool's output contract stays string-typed.
    expect(generatedTool).toMatch(
      /export const getTranscriptOutputSchema = z\.object\(\{[^}]*speakers: z\.array\(SpeakerSchema\)/,
    );
    expect(generatedTool).toMatch(/keywords:\s*transcript\.summary\.keywords != null\s*\?\s*normalizeKeywords\(/);
    expect(generatedTool).toMatch(
      /speakers:\s*transcript\.speakers\s*\?\s*transcript\.speakers\.map\(normalizeSpeaker\)\s*:\s*undefined/,
    );
  });

  // Each case changes one piece of the template the override rewrites; any of
  // them must stop generation rather than ship a tool that still rejects
  // live transcripts.
  it.each([
    {
      what: 'ProviderSummarySchema declaration',
      drift: (template: string) => template.replaceAll('ProviderSummarySchema', 'SummaryResponseSchema'),
    },
    {
      what: 'summary keywords schema',
      drift: (template: string) =>
        template.replace(
          'action_items: z.union([z.string(), z.array(z.string())]).nullish()',
          'action_items: z.array(z.string()).nullish()',
        ),
    },
    {
      what: 'SpeakerSchema declaration',
      drift: (template: string) => template.replace('const SpeakerSchema = ', 'const SpeakerFields = '),
    },
    {
      what: 'provider speakers schema',
      drift: (template: string) =>
        template.replace('speakers: z.array(SpeakerSchema).nullish()', 'speakers: z.array(SpeakerSchema).optional()'),
    },
    {
      what: 'normalizeActionItems declaration',
      drift: (template: string) => template.replaceAll('normalizeActionItems', 'toActionItemText'),
    },
    {
      what: 'summary keywords normalization',
      drift: (template: string) =>
        template.replace(
          'transcript.summary.action_items != null ? normalizeActionItems(transcript.summary.action_items) : transcript.summary.action_items',
          'normalizeActionItems(transcript.summary.action_items ?? [])',
        ),
    },
    {
      what: 'speaker normalization',
      drift: (template: string) =>
        template.replace(
          'speakers: transcript.speakers ?? undefined',
          'speakers: transcript.speakers?.map(speaker => speaker) ?? undefined',
        ),
    },
  ])(
    'refuses to regenerate fireflies get-transcript when the template drifts at the $what',
    async ({ what, drift }) => {
      const templatesDir = resolve(packageRoot, '.templates');
      const templatePath = resolve(templatesDir, 'integrations', 'fireflies', 'actions', 'get-transcript.ts');
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=Mastra Tests', '-c', 'user.email=tests@mastra.ai', ...args], {
          cwd: templatesDir,
          encoding: 'utf8',
        }).trim();
      const drifted = drift(firefliesGetTranscriptTemplate);
      expect(drifted).not.toBe(firefliesGetTranscriptTemplate);
      writeFileSync(templatePath, drifted);
      git('commit', '-qam', `drift fireflies template: ${what}`);
      try {
        await expect(
          addProvider({
            providerId: 'fireflies',
            localId: 'fireflies',
            yes: true,
            expectedTemplateSha: git('rev-parse', 'HEAD'),
          }),
        ).rejects.toThrow(`Unable to adapt fireflies/get-transcript (${what})`);
        expect(existsSync(resolve(packageRoot, 'src/providers/fireflies'))).toBe(false);
      } finally {
        git('reset', '-q', '--hard', templateSha);
      }
    },
  );

  it('lists available providers and searches by installed alias', async () => {
    await addProvider({ providerId: 'first-provider', localId: 'custom', yes: true, expectedTemplateSha: templateSha });

    expect(listProviders({ installedOnly: false, search: 'custom' })).toEqual([
      'first-provider (1 action templates) [installed as custom]',
    ]);
    expect(listProviders({ installedOnly: false, search: 'second' })).toEqual([
      'second-provider (15 action templates)',
    ]);
  });

  it('discovers and generates providers exposed as template symlinks', async () => {
    expect(listProviders({ installedOnly: false, search: 'first-provider-alias' })).toEqual([
      'first-provider-alias (1 action templates)',
    ]);

    await addProvider({
      providerId: 'first-provider-alias',
      localId: 'first-provider-alias',
      yes: true,
      expectedTemplateSha: templateSha,
    });

    const manifest = JSON.parse(
      readFileSync(resolve(packageRoot, 'src/providers/first-provider-alias/.manifest.json'), 'utf8'),
    ) as { providerId: string; localId: string; toolCount: number };
    expect(manifest).toMatchObject({
      providerId: 'first-provider-alias',
      localId: 'first-provider-alias',
      toolCount: 1,
    });
  });

  it('rejects template symlinks that resolve outside the template checkout', async () => {
    expect(listProviders({ installedOnly: false, search: 'outside-provider-alias' })).toEqual([]);
    await expect(
      addProvider({
        providerId: 'outside-provider-alias',
        localId: 'outside-provider-alias',
        yes: true,
        expectedTemplateSha: templateSha,
      }),
    ).rejects.toThrow("Unknown template provider 'outside-provider-alias'");
  });

  it('rejects template action directories and files that resolve outside the template checkout', async () => {
    expect(listProviders({ installedOnly: false, search: 'outside-actions-provider' })).toEqual([]);
    await expect(
      addProvider({
        providerId: 'outside-file-provider',
        localId: 'outside-file-provider',
        yes: true,
        expectedTemplateSha: templateSha,
      }),
    ).rejects.toThrow(
      "Action template 'outside-file-provider/actions/echo.ts' resolves outside the template checkout.",
    );
    expect(existsSync(resolve(packageRoot, 'src/providers/outside-file-provider'))).toBe(false);
  });

  it('adapts shared Office templates for delegated OAuth without changing client-credentials providers', async () => {
    await addProvider({
      providerId: 'microsoft-excel',
      localId: 'microsoft-excel',
      yes: true,
      expectedTemplateSha: templateSha,
    });
    await addProvider({
      providerId: 'microsoft-excel-oauth2-cc',
      localId: 'microsoft-excel-oauth2-cc',
      yes: true,
      expectedTemplateSha: templateSha,
    });

    const delegatedTool = readFileSync(
      resolve(packageRoot, 'src/providers/microsoft-excel/tools/get-user-drive.ts'),
      'utf8',
    );
    expect(delegatedTool).toMatch(/userId:\s*z\s*\.string\(\)\s*\.min\(1\)\s*\.optional\(\)\s*\.describe/);
    expect(delegatedTool).toMatch(
      /endpoint: input\.userId\s*\? `\/v1\.0\/users\/\$\{encodeURIComponent\(input\.userId\)\}\/drive`\s*: ["']\/v1\.0\/me\/drive["']/,
    );
    expect(delegatedTool).toContain(
      "Get the connected user's OneDrive, or another user's drive when userId is provided.",
    );

    const clientCredentialsTool = readFileSync(
      resolve(packageRoot, 'src/providers/microsoft-excel-oauth2-cc/tools/get-user-drive.ts'),
      'utf8',
    );
    expect(clientCredentialsTool).toMatch(
      /userId: z\.string\(\)\.describe\(["']User ID or user principal name\.["']\)/,
    );
    expect(clientCredentialsTool).toContain('endpoint: `/v1.0/users/${encodeURIComponent(input.userId)}/drive`');
    expect(clientCredentialsTool).not.toContain("'/v1.0/me/drive'");

    const delegatedDelete = readFileSync(
      resolve(packageRoot, 'src/providers/microsoft-excel/tools/delete-workbook.ts'),
      'utf8',
    );
    expect(delegatedDelete).toMatch(
      /await platformProxy\.delete\(\{\s*endpoint: [^\n]+\n\s*headers: \{ Prefer: ["']bypass-shared-lock["'] \},\s*retries: 3,/,
    );
    const clientCredentialsDelete = readFileSync(
      resolve(packageRoot, 'src/providers/microsoft-excel-oauth2-cc/tools/delete-workbook.ts'),
      'utf8',
    );
    expect(clientCredentialsDelete).not.toContain('bypass-shared-lock');
  });

  it('rewrites proxy request types and skips actions the platform proxy cannot execute', async () => {
    await addProvider({
      providerId: 'second-provider',
      localId: 'second-provider',
      yes: true,
      expectedTemplateSha: templateSha,
    });

    const generatedTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/proxy-configuration.ts'),
      'utf8',
    );
    expect(generatedTool).toMatch(/import type \{[\s\S]*PlatformProxy,[\s\S]*PlatformProxyRequest,[\s\S]*\} from/);
    expect(generatedTool).toContain('const config: PlatformProxyRequest =');
    expect(generatedTool).not.toContain('ProxyConfiguration');

    const connectionContextTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/connection-context.ts'),
      'utf8',
    );
    expect(connectionContextTool).toContain('await platformProxy.getConnection()');
    expect(connectionContextTool).toContain('await platformProxy.getMetadata()');
    expect(connectionContextTool).toContain('baseUrlOverride: connection.connection_config.projectUrl');
    const inlineContextTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/inline-context-helper.ts'),
      'utf8',
    );
    expect(inlineContextTool).toContain('platformProxy: PlatformProxy,');
    expect(inlineContextTool).not.toContain('typeof action');

    // Only reads of `credentials` on the getConnection() result opt into the
    // credential-fetching variant; a `credentials` input field does not.
    const connectionCredentialsTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/connection-credentials.ts'),
      'utf8',
    );
    expect(connectionCredentialsTool).toContain('await platformProxy.getConnectionWithCredentials()');
    expect(connectionCredentialsTool).not.toContain('platformProxy.getConnection()');
    const inputCredentialsTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/input-credentials.ts'),
      'utf8',
    );
    expect(inputCredentialsTool).toContain('await platformProxy.getConnection()');
    expect(inputCredentialsTool).not.toContain('getConnectionWithCredentials');
    // A shadowing callback parameter named like the connection binding must
    // not count as a credentials read.
    const shadowedCredentialsTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/shadowed-credentials.ts'),
      'utf8',
    );
    expect(shadowedCredentialsTool).toContain('await platformProxy.getConnection()');
    expect(shadowedCredentialsTool).not.toContain('getConnectionWithCredentials');
    // A parenthesized `getConnection()` call still counts as a credentials
    // read and gets the credential-fetching rewrite.
    const parenthesizedCredentialsTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/parenthesized-credentials.ts'),
      'utf8',
    );
    expect(parenthesizedCredentialsTool).toContain('platformProxy.getConnectionWithCredentials()');
    expect(parenthesizedCredentialsTool).not.toMatch(/platformProxy\.getConnection\(\)/);
    expect(existsSync(resolve(packageRoot, 'src/providers/second-provider/tools/unsupported-no-proxy.ts'))).toBe(false);
    // Binary responses (responseType: 'arraybuffer') are supported by the
    // platform proxy, so the fixture generates a tool that preserves the
    // option verbatim for the runtime to honor.
    const arrayBufferTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/arraybuffer-response-type.ts'),
      'utf8',
    );
    expect(arrayBufferTool).toMatch(/responseType:\s*['"]arraybuffer['"]/);

    const genericTypedRequestTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/generic-typed-request.ts'),
      'utf8',
    );
    expect(genericTypedRequestTool).toContain('await platformProxy.get<unknown>');

    const genericProxyRequestTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/generic-proxy-request.ts'),
      'utf8',
    );
    expect(genericProxyRequestTool).toContain('await platformProxy.proxy({');
    expect(genericProxyRequestTool).toMatch(/responseType:\s*['"]arraybuffer['"]/);

    const randomUuidImportTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/random-uuid-import.ts'),
      'utf8',
    );
    expect(randomUuidImportTool).toContain('const randomUUID = () => globalThis.crypto.randomUUID();');
    expect(randomUuidImportTool).not.toContain("from 'crypto'");

    // A template that only pages through `nango.paginate` counts as calling
    // the provider proxy and generates against the runtime paginate helper.
    const paginateTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/paginate-only.ts'),
      'utf8',
    );
    expect(paginateTool).toContain('platformProxy.paginate<{ id: string }>(config)');

    // `z.looseObject()` and `.loose()` don't exist in zod 3, which the package supports.
    const looseObjectTool = readFileSync(
      resolve(packageRoot, 'src/providers/second-provider/tools/loose-object.ts'),
      'utf8',
    );
    expect(looseObjectTool).toMatch(
      /value: z\s*\.object\(\{\s*nested: z\s*\.object\(\{\}\)\s*\.passthrough\(\)\s*\.optional\(\),?\s*\}\)\s*\.passthrough\(\)/,
    );
    expect(looseObjectTool).toMatch(/data: z\s*\.object\(\{\}\)\s*\.passthrough\(\)\s*\.parse\(input\)/);
    expect(looseObjectTool).toMatch(/OutputSchema = z\s*\.object\(\{ value: z\.string\(\) \}\)\s*\.passthrough\(\)/);
    expect(looseObjectTool).not.toMatch(/looseObject\(|\.loose\(/);

    const manifest = JSON.parse(
      readFileSync(resolve(packageRoot, 'src/providers/second-provider/.manifest.json'), 'utf8'),
    ) as { toolCount: number; skippedActions: { action: string; reason: string }[] };
    expect(manifest.toolCount).toBe(14);
    expect(manifest.skippedActions).toEqual([
      {
        action: 'unsupported-no-proxy',
        reason: 'exec does not call the provider proxy',
      },
    ]);
  });

  it('regenerates an unmodified installed provider after confirmation', async () => {
    await addProvider({ providerId: 'first-provider', localId: 'local', yes: true, expectedTemplateSha: templateSha });

    await expect(
      addProvider({ providerId: 'first-provider', localId: 'local', yes: true, expectedTemplateSha: templateSha }),
    ).resolves.toBe(true);
    expect(existsSync(resolve(packageRoot, 'src/providers/local/tools/echo.ts'))).toBe(true);
  });

  it('detects hand edits before overwriting and overwrites only with confirmation', async () => {
    await addProvider({ providerId: 'first-provider', localId: 'local', yes: true, expectedTemplateSha: templateSha });
    const toolFile = resolve(packageRoot, 'src/providers/local/tools/echo.ts');
    writeFileSync(toolFile, `${readFileSync(toolFile, 'utf8')}\n// hand edit\n`);

    await expect(
      addProvider({ providerId: 'first-provider', localId: 'local', yes: false, expectedTemplateSha: templateSha }),
    ).rejects.toThrow("You've modified 1 generated file");
    expect(readFileSync(toolFile, 'utf8')).toContain('// hand edit');

    await addProvider({ providerId: 'first-provider', localId: 'local', yes: true, expectedTemplateSha: templateSha });
    expect(readFileSync(toolFile, 'utf8')).not.toContain('// hand edit');
  });

  it('normalizes a leading-digit local ID into a valid registration identifier', async () => {
    await addProvider({
      providerId: 'first-provider',
      localId: '1custom',
      yes: true,
      expectedTemplateSha: templateSha,
    });

    const providerIndex = readFileSync(resolve(packageRoot, 'src/providers/index.ts'), 'utf8');
    expect(providerIndex).toContain("import { _1customProvider } from './1custom/index.js';");
    const generatedIndex = readFileSync(resolve(packageRoot, 'src/providers/1custom/index.ts'), 'utf8');
    expect(generatedIndex).toContain('export const _1customProvider: ProviderRegistration = {');
  });

  it('ignores dot-prefixed scratch directories when rebuilding the provider index', async () => {
    await addProvider({ providerId: 'first-provider', localId: 'local', yes: true, expectedTemplateSha: templateSha });

    // Simulate a temporary generation dir left behind by a killed run.
    const staleDir = resolve(packageRoot, 'src/providers/.stale.generate-123');
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(resolve(staleDir, 'index.ts'), 'export {};\n');

    await addProvider({ providerId: 'second-provider', localId: 'other', yes: true, expectedTemplateSha: templateSha });
    const providerIndex = readFileSync(resolve(packageRoot, 'src/providers/index.ts'), 'utf8');
    expect(providerIndex).not.toContain('.stale.generate-123');
    expect(listProviders({ installedOnly: true })).toEqual([
      'local <- first-provider (1 tools, 0 skipped)',
      'other <- second-provider (14 tools, 1 skipped)',
    ]);
  });

  it('treats a corrupt manifest as unmanaged instead of throwing a SyntaxError', async () => {
    await addProvider({ providerId: 'first-provider', localId: 'local', yes: true, expectedTemplateSha: templateSha });
    writeFileSync(resolve(packageRoot, 'src/providers/local/.manifest.json'), '{ truncated');

    await expect(
      addProvider({ providerId: 'first-provider', localId: 'local', yes: true, expectedTemplateSha: templateSha }),
    ).rejects.toThrow("Local ID 'local' already exists without a generator manifest");
  });

  it.each([
    [
      'rejects local ID collisions between different template providers',
      'shared',
      'shared',
      "Local ID 'shared' is already assigned to template provider 'first-provider'",
    ],
    [
      'rejects aliases that normalize to an installed provider connection env var',
      'foo-bar',
      'foo_bar',
      "Local ID 'foo_bar' conflicts with installed provider 'foo-bar' via MASTRA_FOO_BAR_CONNECTION_ID",
    ],
  ] as const)('%s', async (_title, localId, localIdValue, expected) => {
    await addProvider({ providerId: 'first-provider', localId, yes: true, expectedTemplateSha: templateSha });

    await expect(
      addProvider({
        providerId: 'second-provider',
        localId: localIdValue,
        yes: true,
        expectedTemplateSha: templateSha,
      }),
    ).rejects.toThrow(expected);
  });

  it('refuses to overwrite an unmanaged provider directory', async () => {
    const unmanagedDir = resolve(packageRoot, 'src/providers/shared');
    mkdirSync(unmanagedDir, { recursive: true });
    writeFileSync(resolve(unmanagedDir, 'index.ts'), 'export {};\n');

    await expect(
      addProvider({ providerId: 'first-provider', localId: 'shared', yes: true, expectedTemplateSha: templateSha }),
    ).rejects.toThrow("Local ID 'shared' already exists without a generator manifest");
  });

  it('rejects unknown providers and unsafe --as values', async () => {
    await expect(
      addProvider({
        providerId: 'missing-provider',
        localId: 'missing-provider',
        yes: true,
        expectedTemplateSha: templateSha,
      }),
    ).rejects.toThrow("Unknown template provider 'missing-provider'");
    await expect(
      addProvider({ providerId: 'first-provider', localId: '../unsafe', yes: true, expectedTemplateSha: templateSha }),
    ).rejects.toThrow('Local ID must be a safe directory identifier');
  });

  it.each(['unsafe-', 'unsafe_', 'unsafe.'])('rejects a local ID ending in a separator: %s', async localId => {
    await expect(
      addProvider({ providerId: 'first-provider', localId, yes: true, expectedTemplateSha: templateSha }),
    ).rejects.toThrow('must end with a letter or number');
  });

  it('removes a provider only after confirmation and updates the provider index', async () => {
    await addProvider({ providerId: 'first-provider', localId: 'local', yes: true, expectedTemplateSha: templateSha });

    await expect(removeProvider({ localId: 'local', yes: false })).rejects.toThrow(
      "Remove provider 'local' generated from 'first-provider'?",
    );
    expect(existsSync(resolve(packageRoot, 'src/providers/local'))).toBe(true);

    await expect(removeProvider({ localId: 'local', yes: true })).resolves.toBe(true);
    expect(existsSync(resolve(packageRoot, 'src/providers/local'))).toBe(false);
    expect(readFileSync(resolve(packageRoot, 'src/providers/index.ts'), 'utf8')).not.toContain('local/index');
  });
});

// #30528: PostHog sends `types` as [columnName, clickhouseType] pairs; the
// template declares string[], so the generator widens it to pairs. These tests
// generate with the repository's prettier config so the output can be compared
// byte for byte with the shipped tool.
describe('posthog run-query generator override', () => {
  /**
   * SHA-256 of `tools/run-query.ts` as the generator wrote it at the pinned
   * template commit, before #30528: the entry in main's
   * `src/providers/posthog/.manifest.json`, equal to
   * `git show d9297364354:packages/connect/src/providers/posthog/tools/run-query.ts | sha256sum`.
   */
  const PRE_OVERRIDE_RUN_QUERY_SHA256 = 'c1957437e66352b83150e3640bcdbb11bcefd3723270199125091e57f1984769';
  /** Template provider ID that resolves to PostHog's pin but skips the PostHog override. */
  const WITHOUT_OVERRIDE = 'posthog-without-override';
  const shippedProviderDir = fileURLToPath(new URL('../providers/posthog/', import.meta.url));

  let packageRoot: string;
  let templatesDir: string;
  let templateSha: string;
  let addProvider: typeof import('../../scripts/add-provider.js').addProvider;
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Mastra Tests', '-c', 'user.email=tests@mastra.ai', ...args], {
      cwd: templatesDir,
      encoding: 'utf8',
    }).trim();
  const generatedRunQuery = () => readFileSync(resolve(packageRoot, 'src/providers/posthog/tools/run-query.ts'));
  const sha256 = (contents: Buffer) => createHash('sha256').update(contents).digest('hex');

  beforeAll(async () => {
    packageRoot = mkdtempSync(resolve(tmpdir(), 'mastra-connect-posthog-run-query-'));
    // The generator formats with the prettier config that applies to its
    // output directory; give the scratch package the one the shipped tools use.
    const prettierConfig = await resolvePrettierConfig(resolve(shippedProviderDir, 'tools', 'run-query.ts'));
    expect(prettierConfig).not.toBeNull();
    writeFileSync(resolve(packageRoot, '.prettierrc'), JSON.stringify(prettierConfig));

    templatesDir = resolve(packageRoot, '.templates');
    for (const providerId of ['posthog', WITHOUT_OVERRIDE]) {
      const actionDir = resolve(templatesDir, 'integrations', providerId, 'actions');
      mkdirSync(actionDir, { recursive: true });
      writeFileSync(resolve(actionDir, 'run-query.ts'), posthogRunQueryTemplate);
    }
    execFileSync('git', ['init', '-q'], { cwd: templatesDir });
    git('add', '.');
    git('commit', '-qm', 'fixtures');
    templateSha = git('rev-parse', 'HEAD');

    process.env.MASTRA_CONNECT_PACKAGE_ROOT = packageRoot;
    vi.resetModules();
    // Only the pin lookup is redirected, so the header names PostHog's pinned
    // commit; the override still keys on the real provider ID and stays off.
    vi.doMock('../../scripts/templates-config.js', async importOriginal => {
      const actual = await importOriginal<typeof import('../../scripts/templates-config.js')>();
      return {
        ...actual,
        templatePinFor: (providerId?: string) =>
          actual.templatePinFor(providerId === WITHOUT_OVERRIDE ? 'posthog' : providerId),
      };
    });
    ({ addProvider } = await import('../../scripts/add-provider.js'));
  });

  beforeEach(() => {
    rmSync(resolve(packageRoot, 'src'), { recursive: true, force: true });
    mkdirSync(resolve(packageRoot, 'src', 'providers'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterAll(() => {
    vi.doUnmock('../../scripts/templates-config.js');
    delete process.env.MASTRA_CONNECT_PACKAGE_ROOT;
    rmSync(packageRoot, { recursive: true, force: true });
  });

  it('reproduces the pre-override run-query tool byte for byte from the fixture when the override is off', async () => {
    await addProvider({
      providerId: WITHOUT_OVERRIDE,
      localId: 'posthog',
      yes: true,
      expectedTemplateSha: templateSha,
    });

    const generated = generatedRunQuery();
    expect(generated.toString('utf8')).toContain('types: z.array(z.string()).nullish(),');
    expect(sha256(generated)).toBe(PRE_OVERRIDE_RUN_QUERY_SHA256);
  });

  it('reproduces the shipped run-query tool and its manifest checksum byte for byte when the override is on', async () => {
    await addProvider({ providerId: 'posthog', localId: 'posthog', yes: true, expectedTemplateSha: templateSha });

    const generated = generatedRunQuery();
    expect(generated.toString('utf8')).toBe(readFileSync(resolve(shippedProviderDir, 'tools', 'run-query.ts'), 'utf8'));
    const shippedManifest = JSON.parse(readFileSync(resolve(shippedProviderDir, '.manifest.json'), 'utf8'));
    expect(sha256(generated)).toBe(shippedManifest.files['tools/run-query.ts']);
  });

  // Each case changes one piece of the template the override rewrites; any of
  // them must stop generation rather than ship a tool that still rejects every
  // query result.
  it.each([
    {
      what: 'ProviderResponseSchema declaration',
      drift: (template: string) => template.replaceAll('ProviderResponseSchema', 'QueryResponseSchema'),
    },
    {
      what: 'provider types schema',
      drift: (template: string) =>
        template.replace(
          'types: z.array(z.string()).nullish(),\n        hogql',
          'types: z.array(z.array(z.string())).nullish(),\n        hogql',
        ),
    },
    {
      what: 'output types schema',
      drift: (template: string) =>
        template.replace(
          "types: z.array(z.string()).nullish().describe('Column types for the result rows.')",
          "types: z.array(z.unknown()).nullish().describe('Column types for the result rows.')",
        ),
    },
    {
      what: 'output types description',
      drift: (template: string) =>
        template.replace('Column types for the result rows.', 'ClickHouse types for each column.'),
    },
    {
      what: 'output types pass-through',
      drift: (template: string) =>
        template.replace('types: providerResponse.types,', 'types: providerResponse.columns,'),
    },
  ])('refuses to regenerate posthog run-query when the template drifts at the $what', async ({ what, drift }) => {
    const templatePath = resolve(templatesDir, 'integrations', 'posthog', 'actions', 'run-query.ts');
    const drifted = drift(posthogRunQueryTemplate);
    expect(drifted).not.toBe(posthogRunQueryTemplate);
    writeFileSync(templatePath, drifted);
    git('commit', '-qam', `drift posthog template: ${what}`);
    try {
      await expect(
        addProvider({
          providerId: 'posthog',
          localId: 'posthog',
          yes: true,
          expectedTemplateSha: git('rev-parse', 'HEAD'),
        }),
      ).rejects.toThrow(`Unable to adapt posthog/run-query (${what})`);
      expect(existsSync(resolve(packageRoot, 'src/providers/posthog'))).toBe(false);
    } finally {
      git('reset', '-q', '--hard', templateSha);
    }
  });
});
