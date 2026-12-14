/** Credentials shared by `MastraProject` and the classes that talk to one project without it. */

export const DEFAULT_API_URL = 'https://platform.mastra.ai';

export function env(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

export function envAccessToken(): string | undefined {
  return env('MASTRA_PLATFORM_ACCESS_TOKEN') ?? env('MASTRA_PLATFORM_SECRET_KEY');
}

/** The `projectId` claim of a project access token (a JWT), read without verifying it. */
export function tokenProjectId(token: string): string | undefined {
  const payload = token.split('.')[1];
  if (!payload) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return claims && typeof claims === 'object' && 'projectId' in claims && typeof claims.projectId === 'string'
      ? claims.projectId
      : undefined;
  } catch {
    return undefined;
  }
}
