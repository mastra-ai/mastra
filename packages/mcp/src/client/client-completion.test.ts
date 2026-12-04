import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createCompletionServer } from '../__fixtures__/completion-server';
import { serveHTTP } from '../server/__tests__/harness.mock';
import type { ServedHTTP } from '../server/__tests__/harness.mock';
import { MCPServer } from '../server/server';
import { MCPClient } from './configuration';

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

describe('MCPClient argument completion', () => {
  let completing: ServedHTTP;
  let slow: ServedHTTP;
  let plain: ServedHTTP;
  let mcp: MCPClient;

  beforeAll(async () => {
    completing = await serveHTTP(createCompletionServer());
    slow = await serveHTTP(createCompletionServer({ completeDelayMs: 2_000 }));
    plain = await serveHTTP(
      new MCPServer({
        name: 'Plain',
        version: '1.0.0',
        tools: {},
        prompts: { listPrompts: async () => [{ name: 'code_review', arguments: [{ name: 'language' }] }] },
      }),
    );
    mcp = new MCPClient({
      id: 'completion-client-test',
      servers: {
        modern: { url: completing.url },
        legacy: { url: completing.url, protocolVersion: 'legacy' },
        slow: { url: slow.url, timeout: 300 },
        plain: { url: plain.url },
      },
    });
  });

  afterAll(async () => {
    await mcp.disconnect();
    await completing.close();
    await slow.close();
    await plain.close();
  });

  it.each(['modern', 'legacy'])('completes prompt arguments and template variables (%s protocol)', async serverName => {
    const language = await mcp.prompts.complete({
      serverName,
      name: 'code_review',
      argument: { name: 'language', value: 'py' },
    });
    expect(language).toEqual({ values: ['python', 'pytorch', 'pyside'], hasMore: false });

    const framework = await mcp.prompts.complete({
      serverName,
      name: 'code_review',
      argument: { name: 'framework', value: 'fl' },
      context: { arguments: { language: 'python' } },
    });
    expect(framework.values).toEqual(['flask']);

    const repo = await mcp.resources.complete({
      serverName,
      uri: 'repo://{owner}/{repo}',
      argument: { name: 'repo', value: 'type' },
      context: { arguments: { owner: 'modelcontextprotocol' } },
    });
    expect(repo).toEqual({ values: ['typescript-sdk'], total: 1, hasMore: false });
  });

  it('reports a server without completions instead of sending the request', async () => {
    const error = await mcp.prompts
      .complete({ serverName: 'plain', name: 'code_review', argument: { name: 'language', value: '' } })
      .catch(e => e);
    expect(error.id).toBe('MCP_CLIENT_COMPLETE_PROMPT_FAILED');
    expect(error.cause).toBeInstanceOf(SdkError);
    expect(error.cause.code).toBe(SdkErrorCode.CapabilityNotSupported);
    expect(error.cause.message).toContain('does not support completions');
  });

  it('passes the server rejection of an unknown prompt through', async () => {
    const error = await mcp.prompts
      .complete({ serverName: 'modern', name: 'missing', argument: { name: 'language', value: '' } })
      .catch(e => e);
    expect(error.id).toBe('MCP_CLIENT_COMPLETE_PROMPT_FAILED');
    expect(error.cause).toMatchObject({ code: -32602 });
  });

  it('gives up on a slow completion after the configured request timeout', async () => {
    const started = Date.now();
    const error = await mcp.resources
      .complete({ serverName: 'slow', uri: 'repo://{owner}/{repo}', argument: { name: 'owner', value: '' } })
      .catch(e => e);
    expect(error.id).toBe('MCP_CLIENT_COMPLETE_RESOURCE_FAILED');
    expect(error.cause?.message).toMatch(/timed out/i);
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});
