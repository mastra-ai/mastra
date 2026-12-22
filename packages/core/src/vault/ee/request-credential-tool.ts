import { z } from 'zod/v4';
import { createTool } from '../../tools/tool';
import { VaultRequestError } from './requests';

const fieldSchema = z.object({
  name: z.string().describe('Field identifier, e.g. "username" or "api_key"'),
  label: z.string().optional().describe('Label shown to the user'),
  secret: z.boolean().optional().describe('Whether to mask the input. Defaults to true.'),
});

// Saved with the suspension, so a resume that carries submitted values is refused before it is persisted.
// `resumeSchema` below only strips them, because its errors quote the input back to the model.
const strictResumeSchema = JSON.stringify(
  z.toJSONSchema(z.strictObject({ ticket: z.string(), declined: z.boolean().optional() })),
);

/**
 * Asks the signed-in user for a credential. The user's form posts the values straight to Vault;
 * the run only ever holds the signed request and, once fulfilled, a grant reference.
 */
export const requestCredentialTool = createTool({
  id: 'request_credential',
  description:
    'Ask the user for a credential such as an API key or login. The user enters it in a secure form and you get back a reference, never the value. If a saved credential is rejected, call this again with the same hosts to replace it. List only the hosts the credential is needed for. Never ask the user to paste a credential into the chat.',
  inputSchema: z.object({
    label: z.string().min(1).describe('Short name for the credential, e.g. "Acme login"'),
    reason: z.string().optional().describe('Why the credential is needed'),
    hosts: z.array(z.string()).min(1).describe('Hostnames the credential may be used on, e.g. "api.acme.com"'),
    fields: z.array(fieldSchema).min(1).max(10),
    header: z.string().optional().describe('Header the credential is sent in, e.g. "Authorization"'),
    format: z.string().optional().describe('Header value with field placeholders, e.g. "Bearer {{token}}"'),
  }),
  suspendSchema: z.object({
    type: z.literal('vault_credential_request'),
    ticket: z.string(),
    label: z.string(),
    reason: z.string().optional(),
    hosts: z.array(z.string()),
    fields: z.array(z.object({ name: z.string(), label: z.string().optional(), secret: z.boolean() })),
    agentId: z.string().optional(),
    expiresAt: z.string(),
  }),
  // Unknown keys are stripped, so a host can't put submitted values into the run by accident.
  resumeSchema: z.object({ ticket: z.string(), declined: z.boolean().optional() }),
  execute: async (input, context) => {
    const vault = context?.mastra?.getVault?.();
    if (!vault) throw new Error('request_credential needs a Vault. Pass `vault` to `new Mastra({ vault })`.');
    const agent = context.agent;
    if (!agent?.suspend)
      return { status: 'unavailable' as const, message: 'Credentials can only be requested during an agent run' };

    const caller = await vault.caller({
      requestContext: context.requestContext,
      agentId: agent.agentId || undefined,
      toolName: 'request_credential',
    });
    const userId = caller && 'userId' in caller.principal ? caller.principal.userId : undefined;
    if (!caller || !userId)
      return { status: 'unavailable' as const, message: 'Only a signed-in user can be asked for credentials' };

    const resume = agent.resumeData as { ticket: string; declined?: boolean } | undefined;
    if (resume) {
      const request = await vault.requests.open({ ticket: resume.ticket, caller });
      // The request must be the one this exact tool call opened, not another one the user has answered.
      if (!request || request.runId !== agent.runId || request.toolCallId !== agent.toolCallId)
        return { status: 'unavailable' as const, message: 'Credential request not found' };
      const grant = await vault.requests.answer(request);
      if (grant)
        return {
          status: 'fulfilled' as const,
          ref: grant.id,
          fields: request.fields.map(f => f.name),
          hosts: grant.hosts,
        };
      const status = resume.declined
        ? ('declined' as const)
        : request.expiresAt.getTime() <= Date.now()
          ? ('expired' as const)
          : ('unanswered' as const);
      return { status, message: `Credential request is ${status}` };
    }

    try {
      const request = await vault.requests.create(caller, {
        ...input,
        toolName: 'request_credential',
        runId: agent.runId,
        toolCallId: agent.toolCallId,
      });
      await agent.suspend(
        {
          type: 'vault_credential_request',
          ticket: request.ticket,
          label: request.label,
          reason: request.reason,
          hosts: request.hosts,
          fields: request.fields.map(f => ({ ...f, secret: f.secret !== false })),
          agentId: request.agentId,
          expiresAt: request.expiresAt.toISOString(),
        },
        { resumeSchema: strictResumeSchema },
      );
    } catch (error) {
      if (error instanceof VaultRequestError) return { status: 'invalid' as const, message: error.message };
      throw error;
    }
  },
});
