import { isRecord } from '../messages/signal-data';

/** Tool id of the built-in credential request tool from `@mastra/core/vault/ee`. */
export const REQUEST_CREDENTIAL_TOOL_NAME = 'request_credential';

/** The request a paused call waits on. Only the id is read: the form shows the server's copy of the rest. */
export function credentialRequestId(suspendPayload: unknown): string | undefined {
  if (!isRecord(suspendPayload) || suspendPayload.type !== 'vault_credential_request') return undefined;
  return typeof suspendPayload.requestId === 'string' ? suspendPayload.requestId : undefined;
}
