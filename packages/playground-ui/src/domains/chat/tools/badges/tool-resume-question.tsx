import { CodeEditor } from '@/ds/components/CodeEditor';

export interface ToolResumeQuestionProps {
  /** What the tool passed to `suspend()`, e.g. its question. */
  payload?: unknown;
}

/** What the suspended tool asked, read-only. */
export function ToolResumeQuestion({ payload }: ToolResumeQuestionProps) {
  if (payload === undefined) return null;
  return (
    <CodeEditor
      data-testid="tool-resume-payload"
      value={typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)}
      editable={false}
      showCopyButton={false}
    />
  );
}
