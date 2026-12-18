// The Sahara sandbox as a provider of Mastra's editor, which makes sandboxes
// from settings it has stored: what can be stored, as a JSON Schema, and how
// a sandbox is made of it.
import type { SandboxProvider } from '@mastra/core/editor';
import type { WorkspaceSandbox } from '@mastra/core/workspace';

import { SaharaSandbox } from './sandbox';

/** What of a SaharaSandbox's options can be stored: everything that is data. */
export interface SaharaProviderConfig {
  id?: string;
  apiUrl?: string;
  apiToken?: string;
  sandboxId?: string;
  image?: string;
  labels?: Record<string, string>;
  env?: Record<string, string>;
  workingDirectory?: string;
  ttlMs?: number;
  pauseAfterMs?: number | null;
  readyTimeoutMs?: number;
  commandTimeoutMs?: number;
  portsFrom?: string[];
  checkpointName?: string;
  seedCheckpointName?: string;
  reattach?: 'best-effort' | 'required';
  instructions?: string;
}

const MILLISECONDS = { type: 'integer', minimum: 1 } as const;
const STRINGS = { type: 'object', additionalProperties: { type: 'string' } } as const;

/**
 * The Sahara sandbox for Mastra's editor.
 *
 * @example
 * ```typescript
 * import { saharaSandboxProvider } from "@mastra/sahara";
 *
 * const editor = new MastraEditor({ sandboxes: { sahara: saharaSandboxProvider } });
 * ```
 */
export const saharaSandboxProvider: SandboxProvider<SaharaProviderConfig> = {
  id: 'sahara',
  name: 'Sahara Sandbox',
  description: 'A Firecracker microVM on a Sahara install, paused with its processes when idle',
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: {
        type: 'string',
        description: 'The logical id: a sandbox started with the same id reconnects to the same one',
      },
      apiUrl: { type: 'string', description: "The install's address; SAHARA_API when not given" },
      apiToken: { type: 'string', description: 'An access token of the install; SAHARA_API_TOKEN when not given' },
      sandboxId: { type: 'string', description: 'A Sahara sandbox (sb_…) to reattach to' },
      image: {
        type: 'string',
        description: "The base image, by name or name@fingerprint; the install's own when not given",
      },
      labels: { ...STRINGS, description: 'Labels to put on the sandbox' },
      env: { ...STRINGS, description: 'Environment variables for every command' },
      workingDirectory: {
        type: 'string',
        description: 'Where commands run when they name no directory; /root when not given',
      },
      ttlMs: { ...MILLISECONDS, description: 'Close the sandbox this long after it is made' },
      pauseAfterMs: {
        type: ['integer', 'null'],
        minimum: 1,
        description:
          'Pause the sandbox after this long unused, with its processes kept; 10 minutes when not given, never when null',
      },
      readyTimeoutMs: {
        ...MILLISECONDS,
        description: 'How long a start or a resume may take; no bound when not given',
      },
      commandTimeoutMs: {
        ...MILLISECONDS,
        description: 'How long a command may run when it names no timeout; no bound when not given',
      },
      portsFrom: {
        type: 'array',
        items: { type: 'string' },
        description: 'The networks that may reach an opened port, as CIDRs',
      },
      checkpointName: {
        type: 'string',
        description: 'The checkpoint snapshot() writes and a new sandbox goes on from; the id when not given',
      },
      seedCheckpointName: {
        type: 'string',
        description: 'The checkpoint a new sandbox goes on from when checkpointName has none',
      },
      reattach: {
        type: 'string',
        enum: ['best-effort', 'required'],
        description: 'Whether a gone sandboxId fails the start',
      },
      instructions: { type: 'string', description: 'Instructions for the agent, in place of the default' },
    },
  },
  createSandbox: config => asWorkspaceSandbox(new SaharaSandbox(storedOptions(config))),
};

const STORED_KEYS = [
  'id',
  'apiUrl',
  'apiToken',
  'sandboxId',
  'image',
  'labels',
  'env',
  'workingDirectory',
  'ttlMs',
  'pauseAfterMs',
  'readyTimeoutMs',
  'commandTimeoutMs',
  'portsFrom',
  'checkpointName',
  'seedCheckpointName',
  'reattach',
  'instructions',
] as const satisfies readonly (keyof SaharaProviderConfig)[];

/**
 * The sandbox options a stored config may set: only the fields of the schema.
 * A stored `apiUrl` is taken only with a stored `apiToken`: the server's own
 * `SAHARA_API_TOKEN` goes only to the server's own `SAHARA_API`, never to an
 * address someone wrote into a stored workspace.
 */
export function storedOptions(config: SaharaProviderConfig): SaharaProviderConfig {
  const options: Record<string, unknown> = {};
  for (const key of STORED_KEYS) {
    if (config[key] !== undefined) {
      options[key] = config[key];
    }
  }
  if (options.apiUrl !== undefined && (typeof config.apiToken !== 'string' || config.apiToken === '')) {
    throw new Error(
      'A stored Sahara sandbox config that sets apiUrl must set apiToken too: the server token is only sent to SAHARA_API',
    );
  }
  return options as SaharaProviderConfig;
}

/**
 * A SaharaSandbox as the WorkspaceSandbox it is. Mastra's types are written
 * without `exactOptionalPropertyTypes`, which this package keeps: under it,
 * the optional `sandboxId?: string` of WorkspaceSandbox is not met by a getter
 * of `string | undefined`, which is what every provider has, Mastra's E2B
 * among them, and what Mastra reads it as. Nothing else differs.
 */
function asWorkspaceSandbox(sandbox: SaharaSandbox): WorkspaceSandbox {
  return sandbox as unknown as WorkspaceSandbox;
}
