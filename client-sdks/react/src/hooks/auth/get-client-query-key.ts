import type { MastraClient } from '@mastra/client-js';
import { hashKey } from '@tanstack/react-query';

const clientQueryKeys = new WeakMap<MastraClient, number>();
let nextClientQueryKey = 0;

/**
 * Returns a stable, non-sensitive query key for a Mastra client instance.
 * A new client is created whenever its connection options change.
 */
export function getClientQueryKey(client: MastraClient) {
  const existingKey = clientQueryKeys.get(client);
  if (existingKey !== undefined) return existingKey;

  const queryKey = nextClientQueryKey++;
  clientQueryKeys.set(client, queryKey);
  return queryKey;
}

const connectionQueryKeys = new Map<string, number>();

/**
 * Like {@link getClientQueryKey}, but the same for two clients that reach the same server as the same caller,
 * such as one made again with another `fetch`.
 */
export function getConnectionQueryKey({ options }: MastraClient) {
  const connection = hashKey([options.baseUrl, options.apiPrefix, options.credentials, options.headers]);
  const queryKey = connectionQueryKeys.get(connection) ?? connectionQueryKeys.size;
  connectionQueryKeys.set(connection, queryKey);
  return queryKey;
}
