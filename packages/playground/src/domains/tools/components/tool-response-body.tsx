import { Code } from '@mastra/playground-ui/components/Code';
import { CodeEditor } from '@mastra/playground-ui/components/CodeEditor';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Spinner } from '@mastra/playground-ui/components/Spinner';
import { IconSend } from '@mastra/playground-ui/icons/central/IconSend';
import type { ToolRun } from '../utils/tool-run';
import { getRunCode } from '../utils/tool-run';

export interface ToolResponseBodyProps {
  isRunning: boolean;
  lastRun?: ToolRun;
}

export function ToolResponseBody({ isRunning, lastRun }: ToolResponseBodyProps) {
  if (isRunning) {
    return (
      <EmptyState iconSlot={<Spinner />} titleSlot="Running…" descriptionSlot="Waiting for the tool to respond." />
    );
  }

  if (!lastRun) {
    return (
      <EmptyState
        iconSlot={<IconSend />}
        titleSlot="No response yet"
        descriptionSlot="Run the tool to see its output here."
      />
    );
  }

  if (lastRun.status === 'error') {
    return (
      <div className="p-4">
        <Code code={getRunCode(lastRun)} size="caption" overflow="scroll" />
      </div>
    );
  }

  return (
    <div className="p-4">
      <CodeEditor
        value={getRunCode(lastRun)}
        language="json"
        editable={false}
        lineNumbers={false}
        showCopyButton={false}
        variant="embedded"
        aria-label="Tool response"
      />
    </div>
  );
}
