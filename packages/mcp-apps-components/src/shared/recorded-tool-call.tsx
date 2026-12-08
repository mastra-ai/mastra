import { RecordedToolCard } from '@mastra/playground-ui/domains/chat/tools/recorded-tool-card';
import type { ToolCardProps } from '@mastra/playground-ui/domains/chat/tools/tool-card';

/** Draws a traced tool call from what the trace recorded: the app has nothing else to draw it with. */
export const renderRecordedToolCall = (call: ToolCardProps) => <RecordedToolCard {...call} />;
