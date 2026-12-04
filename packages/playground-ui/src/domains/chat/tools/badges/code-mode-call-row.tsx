import { memo } from 'react';
import type { CodeModeCallRow as CodeModeCallRowData, CodeModeCallStatus } from '../code-mode';
import { summarizeCodeModeInput } from '../code-mode';
import { agentGlyph } from '@/ds/components/AgentIndicator';
import {
  Activity,
  ActivityContent,
  ActivityDetail,
  ActivityDisclosure,
  ActivityHeader,
  ActivityIcon,
  ActivityLabel,
  ActivitySpacer,
  ActivityTrailing,
  ActivityTrigger,
} from '@/ds/components/ai/activity';
import type { ActivityStatus } from '@/ds/components/ai/activity';
import { ToolCallBody } from '@/ds/components/ai/tool-call';
import { Txt } from '@/ds/components/Txt';
import { useElapsedTime } from '@/hooks/use-elapsed-time';
import { formatDuration, formatElapsed } from '@/utils/duration';

const NestedToolIcon = agentGlyph('tool');

const STATUS_LABEL: Record<CodeModeCallStatus, string> = {
  running: 'running',
  success: 'done',
  error: 'error',
  suspended: 'waiting',
};

export interface CodeModeCallRowProps {
  call: CodeModeCallRowData;
  /** Whether the program is still running, so a running row shimmers and counts up. */
  live?: boolean;
}

function errorText(error: CodeModeCallRowData['error']): string | undefined {
  if (!error) return undefined;
  return error.name ? `${error.name}: ${error.message}` : error.message;
}

function CodeModeCallRowView({ call, live = false }: CodeModeCallRowProps) {
  const running = live && call.status === 'running';
  const elapsed = useElapsedTime(running, call.startedAt);
  const activityStatus: ActivityStatus = call.status === 'error' ? 'error' : running ? 'running' : 'idle';
  const summary = summarizeCodeModeInput(call.input);
  const duration = running ? formatElapsed(elapsed) : formatDuration(call.durationMs);
  const result = call.status === 'error' ? (errorText(call.error) ?? call.output) : call.output;
  const hasBody = call.input !== undefined || result !== undefined;

  return (
    <Activity status={activityStatus} foldable={hasBody} data-testid="code-mode-call" data-call-status={call.status}>
      <ActivityTrigger>
        <ActivityHeader>
          <ActivityIcon>
            <NestedToolIcon aria-hidden />
          </ActivityIcon>
          <ActivityLabel>{call.tool}</ActivityLabel>
          {summary && <ActivityDetail>{`[${summary}]`}</ActivityDetail>}
          <ActivitySpacer />
          <ActivityTrailing>
            <span className="flex items-center gap-2">
              <Txt as="span" variant="meta" tone="muted">
                {STATUS_LABEL[call.status]}
              </Txt>
              {duration && (
                <Txt as="span" variant="meta" tone="muted" font="mono" numeric>
                  {duration}
                </Txt>
              )}
            </span>
          </ActivityTrailing>
          <ActivityDisclosure />
        </ActivityHeader>
      </ActivityTrigger>
      {hasBody && (
        <ActivityContent>
          <ToolCallBody
            toolName={call.tool}
            args={call.input}
            status={activityStatus}
            result={call.status === 'running' ? undefined : result}
          />
        </ActivityContent>
      )}
    </Activity>
  );
}

/**
 * Rows are rebuilt on every progress chunk, but a row's input and output keep their identity
 * (they come from the same event objects), so a row redraws only when its own call changed.
 */
const sameRow = ({ call: prev, live: prevLive }: CodeModeCallRowProps, { call: next, live }: CodeModeCallRowProps) =>
  prevLive === live &&
  prev.key === next.key &&
  prev.tool === next.tool &&
  prev.status === next.status &&
  prev.input === next.input &&
  prev.output === next.output &&
  prev.error?.message === next.error?.message &&
  prev.error?.name === next.error?.name &&
  prev.startedAt === next.startedAt &&
  prev.durationMs === next.durationMs;

/** One nested call: tool, argument summary, status and duration; expands to its input and output or error. */
export const CodeModeCallRow = memo(CodeModeCallRowView, sameRow);
