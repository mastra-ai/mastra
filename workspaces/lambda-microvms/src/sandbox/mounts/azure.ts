import { createHash } from 'node:crypto';

import type { FilesystemMountConfig } from '@mastra/core/workspace';

import { shellQuote } from '../../utils/shell-quote';
import { LOG_PREFIX, requireTool, validateEndpoint, validatePrefix, writeSecretFile } from './types';
import type { MountContext } from './types';

/**
 * Azure Blob mount config for the Lambda MicroVM sandbox (mounted via blobfuse2), as `@mastra/azure`'s `getMountConfig()` gives it.
 *
 * Authentication is selected from the first applicable option:
 *   1. `useDefaultCredential` (managed identity, requires running in Azure)
 *   2. `sasToken`
 *   3. `accountKey`
 *   4. `connectionString` (parsed for AccountName/AccountKey/SharedAccessSignature/BlobEndpoint)
 */
export interface LambdaMicrovmAzureBlobMountConfig extends FilesystemMountConfig {
  type: 'azure-blob';
  /** Azure Blob container name */
  container: string;
  /** Storage account name (required unless supplied via connectionString) */
  accountName?: string;
  /** Storage account access key */
  accountKey?: string;
  /** Shared Access Signature token (without leading '?') */
  sasToken?: string;
  /** Azure Storage connection string */
  connectionString?: string;
  /** Use DefaultAzureCredential / managed identity (mode: msi) */
  useDefaultCredential?: boolean;
  /** Custom blob endpoint (e.g. for sovereign clouds or Azurite) */
  endpoint?: string;
  /**
   * Optional prefix (subdirectory) to mount instead of the entire container.
   * Uses blobfuse2 --subdirectory. Leading/trailing slashes are normalized.
   */
  prefix?: string;
  /** Mount as read-only */
  readOnly?: boolean;
}

// Azure container names: 3-63 lowercase alphanumeric chars or hyphens, no leading/
// trailing hyphen, no consecutive hyphens. Stricter than the generic bucket regex.
const SAFE_CONTAINER_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

function validateContainerName(name: string): void {
  if (!SAFE_CONTAINER_NAME.test(name) || name.includes('--')) {
    throw new Error(
      `Invalid Azure container name: "${name}". Container names must be 3-63 lowercase alphanumeric characters or hyphens, with no consecutive hyphens.`,
    );
  }
}

interface ParsedConnectionString {
  accountName?: string;
  accountKey?: string;
  sasToken?: string;
  endpoint?: string;
  endpointSuffix?: string;
  protocol?: string;
}

function parseConnectionString(cs: string): ParsedConnectionString {
  const out: ParsedConnectionString = {};
  for (const part of cs.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!value) continue;
    if (key === 'AccountName') out.accountName = value;
    else if (key === 'AccountKey') out.accountKey = value;
    else if (key === 'SharedAccessSignature') out.sasToken = value;
    else if (key === 'BlobEndpoint') out.endpoint = value;
    else if (key === 'EndpointSuffix') out.endpointSuffix = value;
    else if (key === 'DefaultEndpointsProtocol') out.protocol = value;
  }
  return out;
}

function yamlString(value: string): string {
  // A line break or other control character would end the quoted string and add lines to blobfuse2's config.
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value))
    throw new Error('Azure mount config values cannot contain control characters');
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

interface ResolvedAuth {
  mode: 'key' | 'sas' | 'msi';
  accountName: string;
  accountKey?: string;
  sasToken?: string;
  endpoint?: string;
}

function resolveAuth(config: LambdaMicrovmAzureBlobMountConfig): ResolvedAuth {
  let accountName = config.accountName;
  let accountKey = config.accountKey;
  let sasToken = config.sasToken;
  let endpoint = config.endpoint;

  if (config.connectionString) {
    const parsed = parseConnectionString(config.connectionString);
    accountName = accountName ?? parsed.accountName;
    accountKey = accountKey ?? parsed.accountKey;
    sasToken = sasToken ?? parsed.sasToken;
    endpoint = endpoint ?? parsed.endpoint;
    // The default endpoint is the account the mount authenticates as: an explicit accountName wins over the string's.
    if (!endpoint && accountName) {
      endpoint = `${parsed.protocol || 'https'}://${accountName}.blob.${parsed.endpointSuffix || 'core.windows.net'}`;
    }
  }

  let mode: 'key' | 'sas' | 'msi';
  if (config.useDefaultCredential) {
    mode = 'msi';
  } else if (sasToken) {
    mode = 'sas';
  } else if (accountKey) {
    mode = 'key';
  } else {
    throw new Error(
      'Azure Blob mount requires credentials: provide connectionString, accountKey + accountName, sasToken + accountName, or useDefaultCredential.',
    );
  }

  if (!accountName) {
    throw new Error('Azure Blob mount requires an accountName (either explicitly or via connectionString).');
  }

  if (endpoint) {
    validateEndpoint(endpoint);
  }

  return { mode, accountName, accountKey, sasToken, endpoint };
}

function buildBlobfuseConfig(container: string, auth: ResolvedAuth, cachePath: string, readOnly: boolean): string {
  const lines: string[] = [
    'allow-other: true',
    'foreground: false',
    `read-only: ${readOnly ? 'true' : 'false'}`,
    'logging:',
    '  type: silent',
    'components:',
    '  - libfuse',
    '  - file_cache',
    '  - attr_cache',
    '  - azstorage',
    'libfuse:',
    '  attribute-expiration-sec: 240',
    '  entry-expiration-sec: 240',
    '  negative-entry-expiration-sec: 120',
    'file_cache:',
    `  path: ${yamlString(cachePath)}`,
    '  timeout-sec: 120',
    'attr_cache:',
    '  timeout-sec: 7200',
    'azstorage:',
    `  mode: ${auth.mode}`,
    `  account-name: ${yamlString(auth.accountName)}`,
    `  container: ${yamlString(container)}`,
  ];
  if (auth.mode === 'key' && auth.accountKey) {
    lines.push(`  account-key: ${yamlString(auth.accountKey)}`);
  } else if (auth.mode === 'sas' && auth.sasToken) {
    lines.push(`  sas: ${yamlString(auth.sasToken)}`);
  }
  if (auth.endpoint) {
    lines.push(`  endpoint: ${yamlString(auth.endpoint.replace(/\/$/, ''))}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * Mount an Azure Blob container using blobfuse2.
 */
export async function mountAzure(
  mountPath: string,
  config: LambdaMicrovmAzureBlobMountConfig,
  ctx: MountContext,
): Promise<void> {
  const { logger } = ctx;

  validateContainerName(config.container);
  const auth = resolveAuth(config);
  const prefix = config.prefix ? validatePrefix(config.prefix) : undefined;

  await requireTool(ctx, 'blobfuse2', 'Azure Blob containers');

  // Per-mount config and cache (hashed mountPath), so concurrent mounts never share them. The config holds the
  // credentials: written 0600 over stdin. Commands run as root, which /dev/fuse needs: no sudo.
  const mountHash = createHash('md5').update(mountPath).digest('hex').slice(0, 8);
  const configPath = `/tmp/.blobfuse2-config-${mountHash}.yaml`;
  const cachePath = `/tmp/blobfuse2-cache-${mountHash}`;
  const yaml = buildBlobfuseConfig(config.container, auth, cachePath, !!config.readOnly);
  await writeSecretFile(ctx, configPath, yaml);

  // blobfuse2 requires an empty cache directory when mounting.
  await ctx.run(`rm -rf ${shellQuote(cachePath)} && mkdir -p ${shellQuote(cachePath)}`);

  const prefixFlags = prefix ? ` --virtual-directory=true --subdirectory=${shellQuote(prefix)}` : '';
  const mountCmd = `blobfuse2 mount ${shellQuote(mountPath)} --config-file=${shellQuote(configPath)}${prefixFlags}`;
  logger.debug(`${LOG_PREFIX} Mounting Azure Blob:`, mountCmd);

  const result = await ctx.run(mountCmd, { timeoutMs: 60_000 });
  logger.debug(`${LOG_PREFIX} blobfuse2 result:`, {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  });
  if (result.exitCode !== 0) {
    throw new Error(`Failed to mount Azure Blob container: ${result.stderr || result.stdout}`);
  }
}
