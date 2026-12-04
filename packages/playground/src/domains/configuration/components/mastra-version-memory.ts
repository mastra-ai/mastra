/** The installed version this browser saw last for a server: `null` when it isn't `mastra dev` (no row). */
export const mastraVersionMemoryKey = (baseUrl: string) => `mastra:studio:${baseUrl}:version`;
export const isStoredMastraVersion = (stored: unknown): stored is string | null =>
  stored === null || typeof stored === 'string';
