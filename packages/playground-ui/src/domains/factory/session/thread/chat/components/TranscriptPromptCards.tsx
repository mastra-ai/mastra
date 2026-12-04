import type { ComponentProps } from 'react';
import { suspensionResumeSchema } from '../services/transcript';
import type { SubagentEntry, SuspensionPrompt, SuspensionResumeData } from '../services/transcript';
import { AskUserPromptAnswers } from './AskUserPromptAnswers';
import { SubmitPlanCard } from './SubmitPlanCard';
import { ToolResume } from '@/domains/chat/tools/badges/tool-resume';
import { withoutResumeSchema } from '@/domains/chat/tools/badges/tool-resume-schema';
import { getCodeModeSuspension } from '@/domains/chat/tools/code-mode';
import { useTranscriptSlots } from '@/domains/chat/transcript/components/slots';
import type { TranscriptSlots } from '@/domains/chat/transcript/components/slots';
import * as AskUser from '@/ds/components/ai/ask-user';
import type { AskUserAnswer, AskUserPayload } from '@/ds/components/ai/ask-user';

import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

const promptCardSuspension =
  'border-border border-l-warning-indicator bg-fill my-2 min-w-0 rounded-lg border border-l-4 px-4 py-3';
const promptTitle = 'mb-1.5';
const promptActions = 'mt-2 flex gap-2';

function lastSegment(id: string): string {
  const parts = id.split('/');
  return parts[parts.length - 1] ?? id;
}

function hasProperty<K extends string>(value: object, key: K): value is object & Record<K, unknown> {
  return key in value;
}

function stringProperty(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object' || !hasProperty(value, key)) return undefined;
  return typeof value[key] === 'string' ? value[key] : undefined;
}

export { ApprovalCard } from '@/domains/chat/transcript';

interface SuspendPayloadShape {
  question?: string;
  options?: AskUserPayload['options'];
  selectionMode?: AskUserPayload['selectionMode'];
  requestedPath?: string;
  reason?: string;
  plan?: { title?: string; summary?: string };
  title?: string;
}

function suspensionPayloadShape(payload: unknown): SuspendPayloadShape {
  const planValue = payload && typeof payload === 'object' && hasProperty(payload, 'plan') ? payload.plan : undefined;
  const plan =
    planValue && typeof planValue === 'object'
      ? {
          title: stringProperty(planValue, 'title'),
          summary: stringProperty(planValue, 'summary'),
        }
      : undefined;

  const optionsValue =
    payload && typeof payload === 'object' && hasProperty(payload, 'options') ? payload.options : undefined;
  const options = Array.isArray(optionsValue)
    ? optionsValue.flatMap(option => {
        const label = stringProperty(option, 'label');
        if (!label) return [];
        const recommended = hasProperty(option, 'recommended') && option.recommended === true;
        return [{ label, description: stringProperty(option, 'description'), ...(recommended ? { recommended } : {}) }];
      })
    : undefined;

  return {
    question: stringProperty(payload, 'question'),
    options,
    selectionMode: stringProperty(payload, 'selectionMode') === 'multi_select' ? 'multi_select' : 'single_select',
    requestedPath: stringProperty(payload, 'requestedPath') ?? stringProperty(payload, 'path'),
    reason: stringProperty(payload, 'reason'),
    title: stringProperty(payload, 'title'),
    plan,
  };
}

/** The chat transcript's `Suspension` slot owns this contract, `isSubmitting` included. */
type SuspensionCardProps = ComponentProps<NonNullable<TranscriptSlots['Suspension']>>;

export function SuspensionCard({ prompt, isSubmitting, onRespond }: SuspensionCardProps) {
  const payload = suspensionPayloadShape(prompt.suspendPayload);
  const SubmitPlan = useTranscriptSlots().SubmitPlan ?? SubmitPlanCard;

  if (prompt.toolName === 'submit_plan') {
    return (
      <SubmitPlan
        toolCallId={prompt.toolCallId}
        input={prompt.suspendPayload}
        isSubmitting={isSubmitting}
        onRespond={response => onRespond(prompt.toolCallId, response, prompt.id)}
      />
    );
  }

  if (prompt.toolName === 'request_access') {
    return (
      <div className={promptCardSuspension} role="group" aria-label="Access request">
        <Txt as="p" variant="subheading" tone="ink" className={promptTitle}>
          Grant access to {payload.requestedPath ?? 'a path'}?
        </Txt>
        {payload.reason && (
          <Txt as="p" variant="caption" tone="muted" className="mt-0.5">
            Reason: {payload.reason}
          </Txt>
        )}
        <div className={promptActions}>
          <Button
            variant="primary"
            size="sm"
            aria-label={`Allow access to ${payload.requestedPath ?? 'the requested path'}`}
            autoFocus
            disabled={isSubmitting}
            onClick={() => onRespond(prompt.toolCallId, 'Yes', prompt.id)}
          >
            Allow
          </Button>
          <Button
            size="sm"
            aria-label={`Deny access to ${payload.requestedPath ?? 'the requested path'}`}
            disabled={isSubmitting}
            onClick={() => onRespond(prompt.toolCallId, 'No', prompt.id)}
          >
            Deny
          </Button>
        </div>
      </div>
    );
  }

  // A tool that says what answer it takes gets a form from that schema; ask_user keeps its own card.
  const resumeSchema = suspensionResumeSchema(prompt);
  if (resumeSchema) {
    return (
      <SchemaSuspensionCard prompt={prompt} schema={resumeSchema} isSubmitting={isSubmitting} onRespond={onRespond} />
    );
  }

  return <AskUserCard prompt={prompt} payload={payload} isSubmitting={isSubmitting} onRespond={onRespond} />;
}

/** Answer data a form can produce, in the shapes a suspended tool is resumed with. */
function toResumeData(value: unknown): SuspensionResumeData {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new Error('This answer cannot be sent to the tool.');
}

function SchemaSuspensionCard({
  prompt,
  schema,
  isSubmitting,
  onRespond,
}: SuspensionCardProps & { schema: Record<string, unknown> }) {
  // A Code Mode program parks on its nested call: show that tool and what it asked.
  const nested = getCodeModeSuspension(prompt.suspendPayload);
  return (
    <div className={promptCardSuspension} role="group" aria-label={`${prompt.toolName} is waiting for input`}>
      <ToolResume key={prompt.id} tool={nested?.call.tool ?? prompt.toolName}>
        <ToolResume.Question payload={nested ? nested.suspendPayload : withoutResumeSchema(prompt.suspendPayload)} />
        <ToolResume.Answer
          schema={schema}
          disabled={isSubmitting}
          onResume={async resumeData => onRespond(prompt.toolCallId, toResumeData(resumeData), prompt.id)}
        />
      </ToolResume>
    </div>
  );
}

function AskUserCard({
  prompt,
  payload,
  isSubmitting,
  onRespond,
}: Pick<SuspensionCardProps, 'prompt' | 'isSubmitting'> & {
  payload: SuspendPayloadShape;
  onRespond: (toolCallId: string, resumeData: AskUserAnswer, promptId: string) => void;
}) {
  const options = payload.options ?? [];
  const selectionMode = options.length > 0 ? payload.selectionMode : 'single_select';

  const handleAnswerSubmit = (answer: AskUserAnswer) => {
    onRespond(prompt.toolCallId, answer, prompt.id);
  };

  return (
    <AskUser.Root
      key={prompt.id}
      className="my-2"
      selectionMode={selectionMode}
      disabled={isSubmitting}
      onSubmit={handleAnswerSubmit}
    >
      <AskUser.Body>
        <AskUser.Question>{payload.question ?? 'The agent has a question'}</AskUser.Question>
        <AskUserPromptAnswers options={options} selectionMode={selectionMode} />
        {isSubmitting ? <AskUser.Pending className="mt-3 block" /> : null}
      </AskUser.Body>
    </AskUser.Root>
  );
}

export function SubagentCard({ entry }: { entry: SubagentEntry }) {
  return (
    <div className="my-2 rounded-lg border border-l-4 border-border border-l-info-indicator bg-fill px-3 py-2">
      <div className="flex items-center gap-2">
        <Badge variant={entry.done ? 'success' : 'info'}>subagent: {entry.agentType}</Badge>
        <Txt tone="muted" variant="meta">
          {lastSegment(entry.modelId)}
        </Txt>
      </div>
      <Txt variant="caption" className="py-1">
        {entry.task}
      </Txt>
    </div>
  );
}
