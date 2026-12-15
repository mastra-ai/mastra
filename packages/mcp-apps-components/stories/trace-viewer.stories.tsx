import type { Meta, StoryObj } from '@storybook/react-vite';
import { renderMcpApp, toolResult } from './mcp-app-story';
import type { McpAppStoryArgs, ToolHandler } from './mcp-app-story';

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();

/** An agent run that called a tool, as the built-in server's `get_trace` returns its spans. */
const spans = [
  { spanId: 'root', parentSpanId: null, name: "agent run: 'weather-agent'", spanType: 'agent_run', from: 0, to: 6 },
  { spanId: 'llm', parentSpanId: 'root', name: "llm: 'gpt-5'", spanType: 'model_generation', from: 1, to: 3 },
  { spanId: 'tool', parentSpanId: 'root', name: "tool: 'get-weather'", spanType: 'tool_call', from: 3, to: 5 },
].map(({ from, to, ...span }) => ({
  traceId: 'trace-1',
  isEvent: false,
  startedAt: at(from),
  endedAt: at(to),
  createdAt: at(from),
  updatedAt: at(to),
  ...span,
}));

/** `get_trace` as the built-in server answers it, `pageSize` spans at a time. */
const getTrace =
  (pageSize = spans.length): ToolHandler =>
  ({ offset = 0 }) => {
    const page = spans.slice(Number(offset), Number(offset) + pageSize);
    const next = Number(offset) + page.length;
    return {
      traceId: 'trace-1',
      spanCount: spans.length,
      spans: page,
      ...(next < spans.length ? { nextOffset: next } : {}),
    };
  };

const getSpan: ToolHandler = ({ spanId }) => {
  const span = spans.find(candidate => candidate.spanId === spanId);
  if (!span) throw new Error(`Span ${String(spanId)} not found`);
  return { span: { ...span, input: { city: 'Lisbon' }, output: { forecast: 'Sunny, 24°C' } } };
};

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The trace viewer, opened by `get_trace` and reading each span in full with `get_span`. */
const meta = {
  title: 'Apps/Trace viewer',
  render: renderMcpApp,
  args: {
    app: 'trace-viewer',
    toolName: 'get_trace',
    toolInput: { traceId: 'trace-1' },
    toolResult: toolResult(getTrace()({ traceId: 'trace-1' })),
    tools: { get_trace: getTrace(), get_span: getSpan },
  },
} satisfies Meta<McpAppStoryArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Trace: Story = {};

/** `get_trace` returned the first span only; the app loads the rest a page at a time. */
export const Paged: Story = {
  args: {
    toolResult: toolResult(getTrace(1)({ traceId: 'trace-1' })),
    tools: {
      get_trace: async args => {
        await delay(800);
        return getTrace(1)(args);
      },
      get_span: getSpan,
    },
  },
};

export const SpanFailsToLoad: Story = {
  args: {
    tools: {
      get_trace: getTrace(),
      get_span: () => {
        throw new Error('Storage timed out');
      },
    },
  },
};

/** The model's call is still running: the host hasn't sent its result. */
export const WaitingForResult: Story = {
  args: { toolResult: undefined },
};

/** The trace viewer opened in Studio, which links each trace back to its page there. */
export const WithStudioLink: Story = {
  args: {
    toolResult: {
      ...toolResult(getTrace()({ traceId: 'trace-1' })),
      _meta: { 'mastra/studioUrl': 'http://localhost:4111' },
    },
  },
};
