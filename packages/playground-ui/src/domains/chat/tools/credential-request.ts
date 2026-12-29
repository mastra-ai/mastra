import { isRecord } from '../messages/signal-data';

/** Tool id of the built-in credential request tool from `@mastra/core/vault/ee`. */
export const REQUEST_CREDENTIAL_TOOL_NAME = 'request_credential';

export interface CredentialRequest {
  /** Signed by Vault. Hosts and fields shown here are checked against it on submit. */
  ticket: string;
  label: string;
  reason?: string;
  hosts: string[];
  fields: { name: string; label?: string; secret: boolean }[];
  expiresAt: string;
}

const isString = (value: unknown): value is string => typeof value === 'string';

/** The request a paused call waits on, read from its suspend payload. */
export function credentialRequest(payload: unknown): CredentialRequest | undefined {
  if (!isRecord(payload) || payload.type !== 'vault_credential_request') return undefined;
  const { ticket, label, reason, hosts, fields, expiresAt } = payload;
  if (!isString(ticket) || !isString(label) || !isString(expiresAt)) return undefined;
  if (!Array.isArray(hosts) || !hosts.every(isString) || !Array.isArray(fields)) return undefined;
  const parsed = fields.flatMap(field =>
    isRecord(field) && isString(field.name)
      ? [{ name: field.name, label: isString(field.label) ? field.label : undefined, secret: field.secret !== false }]
      : [],
  );
  if (parsed.length === 0 || parsed.length !== fields.length) return undefined;
  return { ticket, label, reason: isString(reason) ? reason : undefined, hosts, fields: parsed, expiresAt };
}

const ANSWER_TEXT = {
  fulfilled: 'saved to Vault',
  declined: 'request declined',
  expired: 'request expired',
  unanswered: 'request not answered',
};

/** One line for how a settled call was answered. It says nothing about whether the credential works. */
export function credentialAnswerText(input: unknown, output: unknown): string | undefined {
  if (!isRecord(output)) return undefined;
  const { status } = output;
  if (status !== 'fulfilled' && status !== 'declined' && status !== 'expired' && status !== 'unanswered')
    return undefined;
  const label = isRecord(input) && typeof input.label === 'string' ? input.label : 'Credential';
  return `${label} ${ANSWER_TEXT[status]}`;
}
