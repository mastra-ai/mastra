import { isRecord } from '../messages/signal-data';

/** Tool id of the built-in credential request tool from `@mastra/core/vault/ee`. */
export const REQUEST_CREDENTIAL_TOOL_NAME = 'request_credential';

/** The request a paused call waits on. Only the id is read: the form shows the server's copy of the rest. */
export function credentialRequestId(suspendPayload: unknown): string | undefined {
  if (!isRecord(suspendPayload) || suspendPayload.type !== 'vault_credential_request') return undefined;
  return typeof suspendPayload.requestId === 'string' ? suspendPayload.requestId : undefined;
}

const ANSWER_TEXT = {
  fulfilled: 'saved to Vault',
  declined: 'request declined',
  expired: 'request expired',
};

/** One line for how a settled call was answered. It says nothing about whether the credential works. */
export function credentialAnswerText(input: unknown, output: unknown): string | undefined {
  if (!isRecord(output)) return undefined;
  const { status } = output;
  if (status !== 'fulfilled' && status !== 'declined' && status !== 'expired') return undefined;
  const label = isRecord(input) && typeof input.label === 'string' ? input.label : 'Credential';
  return `${label} ${ANSWER_TEXT[status]}`;
}
