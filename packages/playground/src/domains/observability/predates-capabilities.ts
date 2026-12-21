import { MastraClientError } from '@mastra/client-js';

/** A server older than the capabilities endpoint answers 404: it predates span and thread queries too. */
export function predatesCapabilities(error: Error) {
  return error instanceof MastraClientError && error.status === 404;
}
