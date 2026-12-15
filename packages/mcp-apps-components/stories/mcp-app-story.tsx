import type { McpUiHostCapabilities, McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import { AppBridge, PostMessageTransport } from '@modelcontextprotocol/ext-apps/app-bridge';
import type { Meta } from '@storybook/react-vite';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { action } from 'storybook/actions';

type CallToolResult = Parameters<AppBridge['sendToolResult']>[0];

/** Widths of the chat column hosts render MCP Apps in, picked from Storybook's toolbar. */
export const CHAT_WIDTHS = {
  claude: { title: 'Claude (768px)', width: 768 },
  narrow: { title: 'Narrow (480px)', width: 480 },
  mobile: { title: 'Mobile (375px)', width: 375 },
} as const;

type ChatWidth = keyof typeof CHAT_WIDTHS;
type Theme = 'light' | 'dark';

/** A folder of `src/apps`. */
export type McpAppName = 'greeting' | 'observability-explorer' | 'observability-widget' | 'trace-viewer';

/**
 * Answers one of the server's tools in the browser: returns the tool's JSON, or throws to fail the call with the
 * error's message, as a server tool does.
 */
export type ToolHandler = (args: Record<string, unknown>) => unknown;

export interface McpAppStoryArgs {
  app: McpAppName;
  /** The tool the model called to open the app. */
  toolName: string;
  /** The arguments the model called that tool with. */
  toolInput?: Record<string, unknown>;
  /** What that tool returned. Omit to leave the app waiting for it. */
  toolResult?: CallToolResult;
  /** The server's tools the app calls through the host. */
  tools?: Record<string, ToolHandler>;
  hostContext?: McpUiHostContext;
  capabilities?: McpUiHostCapabilities;
}

/** A tool result carrying `value`, as a server tool returning it answers. */
export function toolResult(value: unknown): CallToolResult {
  const isObject = typeof value === 'object' && value !== null && !Array.isArray(value);
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    ...(isObject ? { structuredContent: value as Record<string, unknown> } : {}),
  };
}

const errorResult = (error: unknown): CallToolResult => ({
  content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
  isError: true,
});

const COLUMN_BACKGROUNDS: Record<Theme, string> = { dark: '#262624', light: '#faf9f5' };
const MIN_HEIGHT = 100;
const MAX_HEIGHT = 2000;

/**
 * Hosts an app the way a chat does: loads `src/apps/<app>/index.html` from Storybook's Vite server into an iframe
 * (so edits hot reload), and plays the host on the other side of the MCP Apps protocol with an `AppBridge` that
 * hands the app the story's tool call and answers its tool calls with the story's handlers.
 */
function McpAppFrame({
  app,
  toolName,
  toolInput,
  toolResult,
  tools,
  hostContext,
  capabilities,
  theme,
  width,
}: McpAppStoryArgs & { theme: Theme; width: number }) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const bridgeRef = useRef<AppBridge>(undefined);
  const [height, setHeight] = useState(MIN_HEIGHT);

  const context: McpUiHostContext = {
    theme,
    platform: 'web',
    displayMode: 'inline',
    availableDisplayModes: ['inline'],
    containerDimensions: { maxWidth: width, maxHeight: MAX_HEIGHT },
    toolInfo: { tool: { name: toolName, inputSchema: { type: 'object' } } },
    ...hostContext,
  };
  const latest = useRef({ toolInput, toolResult, tools, capabilities, context });
  useLayoutEffect(() => {
    latest.current = { toolInput, toolResult, tools, capabilities, context };
  });

  // Changing the story's args remounts the frame (see `renderMcpApp`), so one bridge serves its lifetime. It is connected before the iframe
  // loads so it hears the app's first message, and it answers again when a full reload re-initializes the app.
  useEffect(() => {
    const frame = iframeRef.current!.contentWindow!;
    const bridge = new AppBridge(
      null,
      { name: 'Storybook', version: '1.0.0' },
      {
        openLinks: {},
        serverTools: {},
        message: { text: {} },
        updateModelContext: { text: {}, structuredContent: {} },
        logging: {},
        ...latest.current.capabilities,
      },
      { hostContext: latest.current.context },
    );
    bridge.oninitialized = () => {
      const { toolInput, toolResult } = latest.current;
      void bridge.sendToolInput({ arguments: toolInput ?? {} });
      if (toolResult) void bridge.sendToolResult(toolResult);
    };
    bridge.oncalltool = async ({ name, arguments: args = {} }) => {
      const handler = latest.current.tools?.[name];
      try {
        if (!handler) throw new Error(`The story has no handler for the tool "${name}".`);
        const result = toolResultOf(await handler(args));
        action(`callServerTool: ${name}`)(args, result);
        return result;
      } catch (error) {
        action(`callServerTool: ${name} (failed)`)(args, error);
        return errorResult(error);
      }
    };
    bridge.onmessage = async params => {
      action('sendMessage')(params);
      return {};
    };
    bridge.onupdatemodelcontext = async params => {
      action('updateModelContext')(params);
      return {};
    };
    bridge.onopenlink = async ({ url }) => {
      action('openLink')(url);
      if (/^https?:\/\//.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
      return {};
    };
    bridge.onloggingmessage = params => action('log')(params);
    bridge.onsizechange = ({ height }) => {
      if (height !== undefined) setHeight(Math.min(Math.max(Math.ceil(height), MIN_HEIGHT), MAX_HEIGHT));
    };
    bridgeRef.current = bridge;

    void bridge.connect(new PostMessageTransport(frame, frame)).then(() => {
      iframeRef.current?.setAttribute('src', `/src/apps/${app}/index.html`);
    });
    return () => {
      bridgeRef.current = undefined;
      void bridge.close();
    };
  }, [app]);

  const contextKey = JSON.stringify(context);
  useEffect(() => {
    bridgeRef.current?.setHostContext(JSON.parse(contextKey) as McpUiHostContext);
  }, [contextKey]);

  return (
    <iframe
      ref={iframeRef}
      title={`MCP App: ${app}`}
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
      style={{
        display: 'block',
        width: '100%',
        height,
        border: 'none',
        colorScheme: theme,
      }}
    />
  );
}

/** Results handlers return as they are; anything else is the tool's JSON. */
function toolResultOf(value: unknown): CallToolResult {
  const isResult =
    typeof value === 'object' && value !== null && Array.isArray((value as { content?: unknown }).content);
  return isResult ? (value as CallToolResult) : toolResult(value);
}

/** Renders a story's app in a chat column as wide as the toolbar's chat width, themed as the toolbar picks. */
export const renderMcpApp: Meta<McpAppStoryArgs>['render'] = (args, { globals, id }) => {
  const theme: Theme = globals.theme === 'light' ? 'light' : 'dark';
  const { width } = CHAT_WIDTHS[(globals.chatWidth as ChatWidth | undefined) ?? 'claude'] ?? CHAT_WIDTHS.claude;
  const { tools: _tools, ...serializable } = args;
  return (
    <div
      style={{
        minHeight: '100vh',
        padding: '32px 16px',
        boxSizing: 'border-box',
        background: COLUMN_BACKGROUNDS[theme],
      }}
    >
      <div style={{ maxWidth: width, margin: '0 auto' }}>
        <McpAppFrame key={`${id}:${JSON.stringify(serializable)}`} {...args} theme={theme} width={width} />
      </div>
    </div>
  );
};
