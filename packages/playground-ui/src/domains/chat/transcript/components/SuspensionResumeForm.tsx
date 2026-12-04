import type { SuspensionPrompt, SuspensionResumeData } from '../services/transcript';
import { ToolResume } from '@/domains/chat/tools/badges/tool-resume';
import { withoutResumeSchema } from '@/domains/chat/tools/badges/tool-resume-schema';
import { getCodeModeSuspension } from '@/domains/chat/tools/code-mode';

/** Answer data a form can produce, in the shapes a suspended tool is resumed with. */
function toResumeData(value: unknown): SuspensionResumeData {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new Error('This answer cannot be sent to the tool.');
}

export interface SuspensionResumeFormProps {
  prompt: SuspensionPrompt;
  /** The suspension's resume schema (`suspensionResumeSchema`). */
  schema: Record<string, unknown>;
  isSubmitting: boolean;
  onRespond: (toolCallId: string, resumeData: SuspensionResumeData, promptId: string) => void;
}

/** Answers a suspended tool through its resume schema: what it asked, then a form whose data resumes it. */
export function SuspensionResumeForm({ prompt, schema, isSubmitting, onRespond }: SuspensionResumeFormProps) {
  // A Code Mode program parks on its nested call: show that tool and what it asked.
  const nested = getCodeModeSuspension(prompt.suspendPayload);
  return (
    <ToolResume key={prompt.id} tool={nested?.call.tool ?? prompt.toolName}>
      <ToolResume.Question payload={nested ? nested.suspendPayload : withoutResumeSchema(prompt.suspendPayload)} />
      <ToolResume.Answer
        schema={schema}
        disabled={isSubmitting}
        onResume={async resumeData => onRespond(prompt.toolCallId, toResumeData(resumeData), prompt.id)}
      />
    </ToolResume>
  );
}
