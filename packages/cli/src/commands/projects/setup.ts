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

export async function startProjectSetup(
  file: string,
  opts: PlatformOptions & { validateOnly?: boolean; open?: boolean },
) {
  const text = await readFile(file, 'utf8');
  const validateOnly = opts.validateOnly ?? false;
  let body: string;
  try {
    const config: unknown = file.endsWith('.json') ? JSON.parse(text) : parse(text, { maxAliasCount: 0 });
    body = JSON.stringify({ config, validateOnly });
  } catch {
    throw new Error(`Invalid project config: ${file}. Use JSON or YAML without aliases.`);
  }
  const { accessToken, organizationId } = await organizationCredentials(opts);
  const response = await platformFetch(`${MASTRA_PLATFORM_API_URL}/v1/project-setups`, {
    method: 'POST',
    headers: { ...authHeaders(accessToken, organizationId), 'content-type': 'application/json' },
    body,
  });
  const result: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throwApiError('Project config failed', response.status, accessToken, extractApiErrorDetail(result));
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
