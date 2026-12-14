import { MastraPlatformExporter } from '@mastra/observability';
import { describe, expect, it } from 'vitest';
import { MastraPlatform } from './mastra-platform';

const token = process.env.MASTRA_TEST_SESSION_TOKEN;
const projectId = process.env.MASTRA_TEST_SESSION_PROJECT_ID;

// Reproduce with a browser-login access token only (no Gateway or observability key):
// MASTRA_TEST_SESSION_TOKEN=... MASTRA_TEST_SESSION_PROJECT_ID=... MASTRA_PLATFORM_API_URL=... pnpm vitest run src/mastra-platform-session.live.test.ts
describe.skipIf(!token || !projectId)('session-only Gateway and traces (live)', () => {
  const project = () =>
    new MastraPlatform({ sessionToken: async () => token!, apiUrl: process.env.MASTRA_PLATFORM_API_URL }).getProject(
      projectId!,
    );

  it('completes a Gateway inference with only the session', async () => {
    const gateway = (await project()).getSessionGateway();
    const response = await gateway.fetch(`${gateway.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'Reply with exactly: SESSION-OK' }],
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]!.message.content).toContain('SESSION-OK');
  }, 60_000);

  it('publishes a trace to the selected project with only the session', async () => {
    const config = (await project()).getSessionObservability();
    const accepted: number[] = [];
    const fetchOriginal = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await fetchOriginal(input, init);
      if (String(input).startsWith(config.tracesEndpoint)) accepted.push(response.status);
      return response;
    };
    try {
      const exporter = new MastraPlatformExporter({ ...config, maxRetries: 1 });
      await exporter.exportTracingEvent({
        type: 'span_ended',
        exportedSpan: {
          id: 'a1b2c3d4e5f60718',
          traceId: '0123456789abcdef0123456789abcdef',
          name: 'session live test',
          type: 'agent_run',
          startTime: new Date(Date.now() - 10),
          endTime: new Date(),
          isEvent: false,
          isRootSpan: true,
        },
      } as never);
      await exporter.shutdown();
    } finally {
      globalThis.fetch = fetchOriginal;
    }
    expect(config.tracesEndpoint).toContain(`/v1/server/projects/${projectId}/observability/spans/publish`);
    expect(accepted).toContain(200);
  }, 60_000);
});
