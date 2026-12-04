import { useEffect, useMemo, useState } from 'react';
import { SectionLabel } from '../../components/section-label';
import type { MessageMetadata } from '../../messages/message-metadata';
import { codeModeCallRows, getCodeModeSuspension, nestedApproval, readCodeModeError } from '../code-mode';
import type { CodeModeResult } from '../code-mode';
import { awaitsToolApproval } from './awaits-tool-approval';
import { CodeModeCalls } from './code-mode-calls';
import type { ToolApprovalRequest } from './tool-approval-badge';
import { ToolApprovalBadge } from './tool-approval-badge';
import { ToolResume } from './tool-resume';
import { resumeSchemaOf, withoutResumeSchema } from './tool-resume-schema';
import { agentGlyph } from '@/ds/components/AgentIndicator';
import type { ActivityStatus } from '@/ds/components/ai/activity';
import { Badge } from '@/ds/components/Badge';
import { Code } from '@/ds/components/Code';
import { CodeBlock } from '@/ds/components/CodeBlock';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { formatTypeScript } from '@/utils/formatting';

const CodeToolIcon = agentGlyph('inspecting');

export interface CodeModeBadgeProps extends Omit<ToolApprovalRequest, 'toolCalled'> {
  toolName: string;
  code: string;
  /** The program's final result, once it has finished. */
  result?: CodeModeResult;
  /** The call's `tool-output` chunks so far, while the program runs; non-progress entries are skipped. */
  progress?: ReadonlyArray<unknown>;
  /** The call's suspend payload, while a nested call has it suspended. */
  suspendPayload?: unknown;
  /**
   * The resume schema core stored with the suspension (a JSON string): the nested tool's, passed on
   * by the program. The suspend payload's own `resumeSchema` wins over it.
   */
  resumeSchema?: unknown;
  /** Resumes the parked call with the answer; without it the question shows read-only. */
  onResume?: (resumeData: unknown) => Promise<void>;
  /** The chat is busy, so an answer can't be sent yet. */
  resumeDisabled?: boolean;
  metadata?: MessageMetadata;
  toolCalled?: boolean;
  status?: ActivityStatus;
}

export const CodeModeBadge = ({
  toolName,
  code,
  result,
  progress,
  suspendPayload,
  resumeSchema,
  onResume,
  resumeDisabled,
  metadata,
  toolCallId,
  toolApprovalMetadata,
  isNetwork,
  toolCalled: toolCalledProp,
  status = 'idle',
}: CodeModeBadgeProps) => {
  // Resuming drops the suspension record before the program writes anything new. Its rows stay,
  // with the parked call running again, until progress events or the result take over.
  const [lastSuspension, setLastSuspension] = useState<unknown>(suspendPayload);
  if (suspendPayload !== undefined && suspendPayload !== lastSuspension) setLastSuspension(suspendPayload);
  if (result !== undefined && lastSuspension !== undefined) setLastSuspension(undefined);
  const resumed = suspendPayload === undefined && lastSuspension !== undefined;
  const suspension = getCodeModeSuspension(suspendPayload);

  const {
    calls,
    logs,
    omitted = 0,
  } = useMemo(
    () =>
      codeModeCallRows({
        result,
        progress,
        suspendPayload: suspendPayload ?? lastSuspension,
        resumed,
        pendingApproval: nestedApproval(toolApprovalMetadata, { toolName, code }),
      }),
    [result, progress, suspendPayload, lastSuspension, resumed, toolApprovalMetadata, toolName, code],
  );
  const callCount = calls.length + omitted;
  const error = readCodeModeError(result?.error);
  const resultValue = result?.result;
  const hasResultValue = resultValue !== undefined;

  // Progress alone does not mean the call settled: a nested approval suspends it mid-run.
  const toolCalled = toolCalledProp ?? result !== undefined;
  const waitingForApproval = awaitsToolApproval({ toolApprovalMetadata, toolCalled });
  const waitingForInput = result === undefined && suspendPayload !== undefined && !waitingForApproval;
  // A parked program is not running: say what it waits for instead of shimmering as busy.
  const shownStatus: ActivityStatus = waitingForApproval || waitingForInput ? 'idle' : status;

  // Answering drops the approval or suspension record, which would fold the card mid-transition; keep it open.
  const asksUser = Boolean(toolApprovalMetadata) || waitingForInput;
  const [keepOpen, setKeepOpen] = useState(asksUser);
  if (asksUser && !keepOpen) setKeepOpen(true);
  const waitingText = waitingForApproval ? 'Waiting for approval' : waitingForInput ? 'Waiting for input' : '';

  // The model usually emits the program as a single line; pretty-print it so the
  // highlighted block is readable. Falls back to the raw code if formatting fails
  // (e.g. the program is still streaming and not yet syntactically valid).
  const [formattedCode, setFormattedCode] = useState(code);
  useEffect(() => {
    let cancelled = false;
    formatTypeScript(code)
      .then(pretty => {
        if (!cancelled) setFormattedCode(pretty);
      })
      .catch(() => {
        if (!cancelled) setFormattedCode(code);
      });
    return () => {
      cancelled = true;
    };
  }, [code]);

  return (
    <>
      {/* Always mounted, so screen readers announce each change of its text. */}
      <span role="status" className="sr-only" data-testid="code-mode-waiting">
        {waitingText}
      </span>
      <ToolApprovalBadge
        approval={{
          toolCalled,
          toolCallId,
          toolApprovalMetadata,
          toolName,
          isNetwork,
          isGenerateMode: metadata?.mode === 'generate',
        }}
        data-testid="code-mode-badge"
        icon={<CodeToolIcon className="text-span-tool" />}
        title={toolName}
        detail={callCount > 0 ? `${callCount} ${callCount === 1 ? 'call' : 'calls'}` : undefined}
        status={shownStatus}
        badges={
          waitingForInput ? (
            <Badge variant="warning" emphasis="subtle" size="sm">
              Waiting for input
            </Badge>
          ) : undefined
        }
        initialCollapsed={!keepOpen}
      >
        <div className="space-y-4">
          <div>
            <SectionLabel>Program</SectionLabel>
            <div data-testid="code-mode-program">
              <CodeBlock code={formattedCode} lang="typescript" />
            </div>
          </div>

          {callCount > 0 && (
            <div>
              <SectionLabel>Tool calls</SectionLabel>
              <CodeModeCalls calls={calls} live={shownStatus === 'running'} omitted={omitted} />
            </div>
          )}

          {waitingForInput && (
            <ToolResume
              // A new suspension starts with a fresh form.
              key={suspension?.checkpoint}
              tool={suspension ? suspension.call.tool || toolName : toolName}
            >
              <ToolResume.Question
                payload={suspension ? suspension.suspendPayload : withoutResumeSchema(suspendPayload)}
              />
              {/* Always answerable: the program waits on this call, so JSON stands in for a missing schema. */}
              {onResume && (
                <ToolResume.Answer
                  schema={resumeSchemaOf(suspendPayload, resumeSchema)}
                  onResume={onResume}
                  disabled={resumeDisabled}
                />
              )}
            </ToolResume>
          )}

          {error && (
            <div>
              <SectionLabel>Error</SectionLabel>
              <Code
                data-testid="code-mode-error"
                className="rounded-md bg-muted px-3 py-2 text-caption break-words whitespace-pre-wrap text-destructive-foreground"
                code={`${error.name ? `${error.name}: ` : ''}${error.message}${typeof error.line === 'number' ? ` (line ${error.line})` : ''}`}
              />
            </div>
          )}

          {hasResultValue && (
            <div>
              <SectionLabel>Result</SectionLabel>
              {typeof resultValue === 'string' ? (
                <Code
                  className="max-h-60 overflow-auto rounded-md bg-muted px-3 py-2 text-caption break-words whitespace-pre-wrap"
                  data-testid="code-mode-result"
                  code={resultValue}
                />
              ) : (
                <CodeEditor data={resultValue as Record<string, unknown>} data-testid="code-mode-result" />
              )}
            </div>
          )}

          {logs.length > 0 && (
            <div>
              <SectionLabel>Logs</SectionLabel>
              <Code
                data-testid="code-mode-logs"
                className="max-h-60 overflow-auto rounded-md bg-muted px-3 py-2 text-caption break-words whitespace-pre-wrap"
                code={logs.join('\n')}
              />
            </div>
          )}
        </div>
      </ToolApprovalBadge>
    </>
  );
};
