import { authHeaders, MASTRA_PLATFORM_API_URL, platformFetch } from './client.js';

/**
 * Whether the platform has the `scoped-api-keys` flag on for this user and
 * org. Keys minted while it is off stay unscoped, as before; any failure
 * reads as off so key creation never breaks on the flag lookup.
 */
export async function scopedApiKeysEnabled(token: string, orgId: string): Promise<boolean> {
  try {
    const res = await platformFetch(`${MASTRA_PLATFORM_API_URL}/v1/feature-flags`, {
      headers: authHeaders(token, orgId),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { flags?: Record<string, unknown> };
    return body.flags?.['scoped-api-keys'] === true;
  } catch {
    return false;
  }
}
