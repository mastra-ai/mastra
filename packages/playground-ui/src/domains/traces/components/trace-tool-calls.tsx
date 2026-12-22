import type { McpAppToolInfo } from '@mastra/react/hooks/mcps';
import type { ReactNode } from 'react';
import type { ToolCardProps } from '@/domains/chat/tools/tool-card';

/** How the tool calls a trace recorded are drawn, wherever they show (turn messages, a span's Output). */
export interface TraceToolCallsProps {
  /** The agent's MCP app tools (`useMcpAppTools`), so their calls are told apart; optional. */
  mcpAppTools?: Record<string, McpAppToolInfo>;
  /**
   * Draws each tool call. The host draws it, with whatever data it has: `RecordedToolCard` draws the call
   * from what the trace recorded, and Studio draws the chat's live cards. Keep it stable across renders,
   * e.g. a function declared outside the component.
   */
  renderToolCall: (call: ToolCardProps) => ReactNode;
}
