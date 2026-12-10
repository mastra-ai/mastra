import { describe, expect, it } from 'vitest';

import { mcpClientSetups } from './mcpClientSetups';

const url = 'https://acme.example/api/mcp';

describe('mcpClientSetups', () => {
  it('covers each client, in order', () => {
    expect(mcpClientSetups(url).map(setup => setup.label)).toEqual([
      'Claude Code',
      'Codex',
      'Cursor',
      'Claude',
      'ChatGPT',
      'Other clients',
    ]);
  });

  it('fills every snippet in with the endpoint URL', () => {
    for (const setup of mcpClientSetups(url)) expect(setup.snippet.code).toContain(url);
  });

  it('gives commands for the terminal clients', () => {
    const [claudeCode, codex] = mcpClientSetups(url);
    expect(claudeCode?.snippet.code).toBe(`claude mcp add --transport http factory ${url}`);
    expect(codex?.snippet.code).toBe(`codex mcp add factory --url ${url}`);
  });

  it('writes JSON configs that parse and name the server', () => {
    const json = mcpClientSetups(url).filter(setup => setup.snippet.lang === 'json');
    expect(json).toHaveLength(2);
    for (const setup of json) {
      const config = JSON.parse(setup.snippet.code) as { mcpServers: { factory: { url: string } } };
      expect(config.mcpServers.factory.url).toBe(url);
    }
  });

  it('escapes the URL inside JSON', () => {
    const odd = 'https://acme.example/api/mcp?x="y"';
    const cursor = mcpClientSetups(odd).find(setup => setup.id === 'cursor');
    expect(
      (JSON.parse(cursor?.snippet.code ?? '{}') as { mcpServers: { factory: { url: string } } }).mcpServers.factory.url,
    ).toBe(odd);
  });
});
