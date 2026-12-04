import { CodeModeCalls } from '@/domains/chat/tools/badges/code-mode-calls';
import { codeModeCallRows } from '@/domains/chat/tools/code-mode';
import type { CodeModeCall, CodeModeResult } from '@/domains/chat/tools/code-mode';
import { stringifyToolValue, ToolCallMono, ToolCallOutput } from '@/ds/components/ai/tool-call';

function errorText({ name, message, line }: NonNullable<CodeModeResult['error']>): string {
  return `${name ? `${name}: ` : ''}${message}${typeof line === 'number' ? ` (line ${line})` : ''}`;
}

/**
 * A Code Mode call's expanded row: the program, one row per nested call, then what it logged and
 * returned. Rows come from the final result, the suspend payload while parked, or the call's
 * `tool-output` progress when the host keeps it.
 */
export function CodeModeToolBody({
  call,
  suspendPayload,
  running,
}: {
  call: CodeModeCall;
  suspendPayload?: unknown;
  /** The program is running, not parked, so running rows shimmer. */
  running: boolean;
}) {
  const { calls, logs, omitted } = codeModeCallRows({
    result: call.result,
    progress: call.progress,
    suspendPayload,
  });
  const error = call.result?.error;
  const value = call.result?.result;

  return (
    <>
      <ToolCallMono copyText={call.code} className="text-foreground" data-testid="code-mode-program">
        {call.code}
      </ToolCallMono>
      <CodeModeCalls calls={calls} live={running} omitted={omitted} />
      {logs.length > 0 && <ToolCallOutput text={logs.join('\n')} data-testid="code-mode-logs" />}
      {error && <ToolCallOutput text={errorText(error)} error data-testid="code-mode-error" />}
      {value !== undefined && <ToolCallOutput text={stringifyToolValue(value)} data-testid="code-mode-result" />}
    </>
  );
}
