import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { z } from 'zod';
import {
  authHeaders,
  extractApiErrorDetail,
  MASTRA_PLATFORM_API_URL,
  MASTRA_STUDIO_URL,
  platformFetch,
  throwApiError,
} from '../auth/client.js';
import { openBrowser } from '../auth/credentials.js';
import type { PlatformOptions } from '../platform/shared.js';
import { organizationCredentials, print } from '../platform/shared.js';

const SPEC_URL = 'https://mastra.ai/reference/cli/project-config';

const configProblems = z.object({
  detail: z.string(),
  errors: z.array(z.object({ field: z.string(), message: z.string() })).min(1),
});

/** One problem per line, each with the path in the file, so whoever wrote the config can fix them all at once. */
function describeConfigProblems(file: string, result: unknown) {
  const parsed = configProblems.safeParse(result);
  if (!parsed.success) return extractApiErrorDetail(result);
  const { detail, errors } = parsed.data;
  return [
    `${detail} in ${file}:`,
    ...errors.map(({ field, message }) => `  ${field}: ${message}`),
    `See ${SPEC_URL}`,
  ].join('\n');
}

/** JSON, or YAML without aliases: an alias can expand a small file into a huge config. */
export function parseProjectConfig(file: string, text: string): unknown {
  try {
    return file.endsWith('.json') ? JSON.parse(text) : parse(text, { maxAliasCount: 0 });
  } catch {
    throw new Error(`Invalid project config: ${file}. Use JSON or YAML without aliases. See ${SPEC_URL}`);
  }
}

export async function startProjectSetup(
  file: string,
  opts: PlatformOptions & { validateOnly?: boolean; open?: boolean },
) {
  const config = parseProjectConfig(file, await readFile(file, 'utf8'));
  const validateOnly = opts.validateOnly ?? false;
  const body = JSON.stringify({ config, validateOnly });
  const { accessToken, organizationId } = await organizationCredentials(opts);
  const response = await platformFetch(`${MASTRA_PLATFORM_API_URL}/v1/project-setups`, {
    method: 'POST',
    headers: { ...authHeaders(accessToken, organizationId), 'content-type': 'application/json' },
    body,
  });
  const result: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const detail = response.status === 400 ? describeConfigProblems(file, result) : extractApiErrorDetail(result);
    throwApiError('Project config failed', response.status, accessToken, detail);
  }
  if (validateOnly) {
    const checked = z.object({ valid: z.literal(true) }).parse(result);
    return print(opts, checked, () => 'Project config is valid. No project created.');
  }
  const { setupId } = z.object({ setupId: z.uuid() }).parse(result);
  const setupUrl = new URL(
    `/orgs/${encodeURIComponent(organizationId)}/projects/create/config/${setupId}`,
    MASTRA_STUDIO_URL,
  ).href;
  print(opts, { setupId, setupUrl }, () => `Finish or resume setup in your browser: ${setupUrl}`);
  if (!opts.json && opts.open !== false) await openBrowser(setupUrl);
}
