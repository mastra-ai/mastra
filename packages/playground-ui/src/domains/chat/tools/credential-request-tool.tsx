import type { SubmitVaultCredentialRequestParams } from '@mastra/client-js';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { CredentialRequest } from './credential-request';
import { useToolCall } from '@/domains/chat/context/tool-call-context';
import { Button } from '@/ds/components/Button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/ds/components/Card';
import { Checkbox } from '@/ds/components/Checkbox';
import { Field, FieldLabel, Fieldset, FieldsetLegend } from '@/ds/components/Field';
import { Input } from '@/ds/components/Input';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';
import { IconLock } from '@/ds/icons/central/IconLock';
import { Icon } from '@/ds/icons/Icon';

export interface CredentialRequestToolProps {
  toolCallId: string;
  request: CredentialRequest;
  onSubmit: (answer: SubmitVaultCredentialRequestParams) => Promise<unknown>;
}

/** Vault takes each request once, so a conflict means the values were saved before the run was resumed. */
const alreadyAnswered = (error: unknown) => error instanceof Error && 'status' in error && error.status === 409;

/**
 * Form for a paused `request_credential` call. Values go straight to Vault; the run is resumed with
 * the request ticket only, so they never reach the chat or the model.
 */
export const CredentialRequestTool = ({ toolCallId, request, onSubmit }: CredentialRequestToolProps) => {
  const { approveToolcall, isRunning, toolCallApprovals } = useToolCall();
  const alreadyResumed = toolCallApprovals[toolCallId] !== undefined;
  const resumedRef = useRef(false);
  const [answer, setAnswer] = useState<'saved' | 'declined'>();
  const { ticket } = request;

  // A streaming run can't be resumed yet, so an answer given meanwhile waits for it.
  useEffect(() => {
    if (!answer || alreadyResumed || isRunning || resumedRef.current) return;
    resumedRef.current = true;
    void approveToolcall(toolCallId, answer === 'declined' ? { ticket, declined: true } : { ticket });
  }, [answer, alreadyResumed, isRunning, approveToolcall, toolCallId, ticket]);

  if (answer || alreadyResumed) {
    return (
      <Txt as="p" variant="body-sm" tone="muted" role="status">
        {answer === 'saved' ? 'Credential saved to Vault.' : 'Continuing…'}
      </Txt>
    );
  }

  return (
    <CredentialRequestForm
      request={request}
      onSubmit={async values => {
        try {
          await onSubmit(values);
        } catch (error) {
          if (!alreadyAnswered(error)) throw error;
        }
        setAnswer('saved');
      }}
      onDecline={() => setAnswer('declined')}
    />
  );
};

/** What is left of the form once the call has settled. */
export const CredentialAnswer = ({ text }: { text: string }) => (
  <Txt as="p" variant="body-sm" tone="muted">
    {text}
  </Txt>
);

const CredentialRequestForm = ({
  request,
  onSubmit,
  onDecline,
}: {
  request: CredentialRequest;
  onSubmit: (answer: SubmitVaultCredentialRequestParams) => Promise<void>;
  onDecline: () => void;
}) => {
  const [values, setValues] = useState<Record<string, string>>({});
  const [hosts, setHosts] = useState(request.hosts);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string>();
  const complete = hosts.length > 0 && request.fields.every(field => values[field.name]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!complete || sending) return;
    setSending(true);
    setFailure(undefined);
    try {
      await onSubmit({ ticket: request.ticket, values, hosts });
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
      setSending(false);
    }
  };

  return (
    <form
      aria-label="Credential request"
      autoComplete="off"
      className="my-2 max-w-md wrap-break-word"
      onSubmit={event => void submit(event)}
    >
      <Card>
        <CardHeader>
          <CardTitle>{request.label}</CardTitle>
          <CardDescription>{request.reason ?? 'The agent needs this credential to continue.'}</CardDescription>
        </CardHeader>

        <CardContent>
          {request.fields.map(field => (
            <Field key={field.name}>
              <FieldLabel>{field.label ?? field.name}</FieldLabel>
              <Input
                type={field.secret === false ? 'text' : 'password'}
                autoComplete={field.secret === false ? 'off' : 'new-password'}
                value={values[field.name] ?? ''}
                disabled={sending}
                onChange={event => {
                  const { value } = event.target;
                  setValues(current => ({ ...current, [field.name]: value }));
                }}
              />
            </Field>
          ))}

          {request.hosts.length > 1 ? (
            <Fieldset>
              <FieldsetLegend>Allow sending to</FieldsetLegend>
              {request.hosts.map(host => (
                <label key={host} className="flex items-center gap-2 break-all">
                  <Checkbox
                    aria-label={host}
                    checked={hosts.includes(host)}
                    disabled={sending}
                    onCheckedChange={checked =>
                      setHosts(current =>
                        request.hosts.filter(h => (h === host ? checked === true : current.includes(h))),
                      )
                    }
                  />
                  <Txt as="span" variant="body-sm" tone="ink">
                    {host}
                  </Txt>
                </label>
              ))}
            </Fieldset>
          ) : null}

          <div className="flex items-start gap-2">
            <Icon size="sm" tone="muted" className="shrink-0">
              <IconLock aria-hidden />
            </Icon>
            <Txt as="p" variant="caption" tone="muted" className="min-w-0">
              {request.hosts.length === 1 ? (
                <>
                  Only sent to{' '}
                  <Txt as="span" variant="caption" tone="ink">
                    {request.hosts[0]}
                  </Txt>
                  .{' '}
                </>
              ) : null}
              The agent never sees it.
            </Txt>
          </div>

          {failure ? (
            <div role="alert">
              <Notice variant="destructive" title="Couldn't save the credential">
                <Notice.Message>{failure}</Notice.Message>
              </Notice>
            </div>
          ) : null}
        </CardContent>

        <CardFooter>
          <div className="ml-auto flex gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={sending} onClick={onDecline}>
              Decline
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={!complete || sending}>
              Save and continue
            </Button>
          </div>
        </CardFooter>
      </Card>
    </form>
  );
};
