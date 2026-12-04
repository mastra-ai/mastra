import { MASTRA_STUDIO_CONFIG_LOCAL_STORAGE_KEY } from '@/domains/configuration/context/studio-config-context';

/** The Mastra server Studio talks to by default, from the values the CLI injects into `index.html`. */
export function getStudioEndpoint(): string {
  const protocol = window.MASTRA_SERVER_PROTOCOL || 'http';
  const host = window.MASTRA_SERVER_HOST || 'localhost';
  const port = window.MASTRA_SERVER_PORT || 4111;
  const cloudApiEndpoint = window.MASTRA_CLOUD_API_ENDPOINT || '';
  const autoDetectUrl = window.MASTRA_AUTO_DETECT_URL === 'true';
  return cloudApiEndpoint || (autoDetectUrl ? window.location.origin : `${protocol}://${host}:${port}`);
}

/**
 * The server Studio will settle on, before its config loads: the one saved in this browser, else the default. Lets
 * the boot shell read what was remembered for that server.
 */
export function getExpectedStudioBaseUrl(): string {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(MASTRA_STUDIO_CONFIG_LOCAL_STORAGE_KEY) ?? 'null');
    if (stored && typeof stored === 'object' && 'baseUrl' in stored && typeof stored.baseUrl === 'string') {
      return stored.baseUrl;
    }
  } catch {
    // Unreadable storage: fall back to the default server.
  }
  return getStudioEndpoint();
}
