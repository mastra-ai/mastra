/** The name each client registers this Factory's server under. */
export const MCP_SERVER_NAME = 'factory';

export interface McpClientSetup {
  id: string;
  label: string;
  /** What to do, in order. */
  steps: string[];
  snippet: { lang: 'sh' | 'json' | 'text'; code: string };
}

function mcpServersJson(server: Record<string, unknown>): string {
  return JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: server } }, null, 2);
}

/** How to connect each MCP client to the endpoint at `url`, with snippets filled in. */
export function mcpClientSetups(url: string): McpClientSetup[] {
  const hostedClientNote = 'It connects from its own servers, so this Factory must be reachable over public HTTPS.';
  return [
    {
      id: 'claude-code',
      label: 'Claude Code',
      steps: ['Run this in your terminal.', 'In Claude Code, run /mcp, pick the factory server and sign in.'],
      snippet: { lang: 'sh', code: `claude mcp add --transport http ${MCP_SERVER_NAME} ${url}` },
    },
    {
      id: 'codex',
      label: 'Codex',
      steps: [
        'Run this in your terminal.',
        `Then run codex mcp login ${MCP_SERVER_NAME} to sign in.`,
        `Or add a [mcp_servers.${MCP_SERVER_NAME}] table with url = "${url}" to ~/.codex/config.toml.`,
      ],
      snippet: { lang: 'sh', code: `codex mcp add ${MCP_SERVER_NAME} --url ${url}` },
    },
    {
      id: 'cursor',
      label: 'Cursor',
      steps: ['Add this to ~/.cursor/mcp.json.', 'Cursor asks you to sign in when it connects.'],
      snippet: { lang: 'json', code: mcpServersJson({ url }) },
    },
    {
      id: 'claude',
      label: 'Claude',
      steps: [
        'In Claude (claude.ai or Claude Desktop), open Settings → Connectors → Add custom connector.',
        'Paste this URL, then sign in when asked.',
        hostedClientNote,
      ],
      snippet: { lang: 'text', code: url },
    },
    {
      id: 'chatgpt',
      label: 'ChatGPT',
      steps: [
        'In ChatGPT, open Plugins and select + → Add custom MCP server.',
        'Paste this URL and choose OAuth, then sign in when asked.',
        hostedClientNote,
      ],
      snippet: { lang: 'text', code: url },
    },
    {
      id: 'json',
      label: 'Other clients',
      steps: [
        'Most clients that speak MCP over HTTP take a config like this and sign in with OAuth.',
        'For a client that can’t sign in, keep the headers entry and put a token in it (see Signing in below). Leave it out otherwise.',
      ],
      snippet: { lang: 'json', code: mcpServersJson({ url, headers: { Authorization: 'Bearer <YOUR_TOKEN>' } }) },
    },
  ];
}
