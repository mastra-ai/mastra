import { RecordedToolCard } from '@/domains/chat/tools/recorded-tool-card';
import type { ToolCardProps } from '@/domains/chat/tools/tool-card';

/** How a host with only the trace draws its tool calls, as the MCP apps do: from what the trace recorded. */
export const renderRecordedToolCall = (call: ToolCardProps) => <RecordedToolCard {...call} />;
