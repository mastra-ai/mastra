import type { SubmitVaultCredentialRequestParams, VaultCredentialRequestResponse } from '@mastra/client-js';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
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

interface CredentialRequestActions {
  onSubmit: (answer: SubmitVaultCredentialRequestParams) => Promise<unknown>;
  onDecline: () => Promise<unknown>;
}

export interface CredentialRequestToolProps extends CredentialRequestActions {
  toolCallId: string;
  request: VaultCredentialRequestResponse;
}

/**
 * Form for a paused `request_credential` call. Values go straight to Vault; the run is resumed with
 * the request id only, so they never reach the chat or the model.
 */
export const CredentialRequestTool = ({ toolCallId, request, onSubmit, onDecline }: CredentialRequestToolProps) => {
  const { approveToolcall, isRunning, toolCallApprovals } = useToolCall();
  const alreadyResumed = toolCallApprovals[toolCallId] !== undefined;
  const resumedRef = useRef(false);
  const answered = request.status === 'fulfilled' || request.status === 'declined';

  // Also covers a reload between answering and resuming. A streaming run can't be resumed yet.
  useEffect(() => {
    if (!answered || alreadyResumed || isRunning || resumedRef.current) return;
    resumedRef.current = true;
    void approveToolcall(toolCallId, { requestId: request.id });
  }, [answered, alreadyResumed, isRunning, approveToolcall, toolCallId, request.id]);

  if (request.status === 'pending') {
    return <CredentialRequestForm request={request} onSubmit={onSubmit} onDecline={onDecline} />;
  }

  if (request.status === 'expired') {
    return (
      <CredentialRequestToolError
        toolCallId={toolCallId}
        requestId={request.id}
        error={new Error('This request has expired.')}
      />
    );
  }

  return (
    <Txt as="p" variant="body-sm" tone="muted" role="status">
      {STATUS_TEXT[request.status]}
    </Txt>
  );
};

const STATUS_TEXT = {
  submitting: 'Saving credential to Vault…',
  fulfilled: 'Credential saved to Vault.',
  declined: 'Credential request declined.',
};

/** What is left of the form once the call has settled. */
export const CredentialAnswer = ({ text }: { text: string }) => (
  <Txt as="p" variant="body-sm" tone="muted">
    {text}
  </Txt>
);

export interface CredentialRequestToolErrorProps {
  toolCallId: string;
  requestId: string;
  error: Error;
}

/** The request can't be answered any more: the user can only let the run go on without it. */
export const CredentialRequestToolError = ({ toolCallId, requestId, error }: CredentialRequestToolErrorProps) => {
  const { approveToolcall, isRunning, toolCallApprovals } = useToolCall();
  const [resumed, setResumed] = useState(false);

  return (
    <section aria-label="Credential request" className="my-2 space-y-3">
      <Notice variant="warning" title="Credential request unavailable">
        <Notice.Message>{error.message}</Notice.Message>
      </Notice>
      <Button
        size="sm"
        disabled={resumed || isRunning || toolCallApprovals[toolCallId] !== undefined}
        onClick={() => {
          setResumed(true);
          void approveToolcall(toolCallId, { requestId });
        }}
      >
        Continue without it
      </Button>
    </section>
  );
};

const CredentialRequestForm = ({
  request,
  onSubmit,
  onDecline,
}: CredentialRequestActions & { request: VaultCredentialRequestResponse }) => {
  const [values, setValues] = useState<Record<string, string>>({});
  const [hosts, setHosts] = useState(request.hosts);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string>();
  const complete = hosts.length > 0 && request.fields.every(field => values[field.name]);

  const send = async (action: () => Promise<unknown>) => {
    setSending(true);
    setFailure(undefined);
    try {
      await action();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!complete || sending) return;
    void send(() => onSubmit({ values, hosts }));
  };

  return (
    <form
      aria-label="Credential request"
      autoComplete="off"
      className="my-2 max-w-md wrap-break-word"
      onSubmit={submit}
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
              <Notice variant="destructive" title="Couldn't answer the request">
                <Notice.Message>{failure}</Notice.Message>
              </Notice>
            </div>
          ) : null}
        </CardContent>

        <CardFooter>
          <div className="ml-auto flex gap-2">
            <Button type="button" variant="ghost" size="sm" disabled={sending} onClick={() => void send(onDecline)}>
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
