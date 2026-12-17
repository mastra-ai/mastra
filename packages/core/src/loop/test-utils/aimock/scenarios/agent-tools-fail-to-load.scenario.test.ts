import { expect, it } from 'vitest';
import { Observability } from '../../../../../../../observability/mastra/src/default';
import type { TracingEvent } from '../../../../observability';
import { SpanType, TracingEventType } from '../../../../observability';
import { createSharedAgent, describeForAllEngines, useLoopScenarioAimock } from '../aimock-scenario';

/**
 * An agent's tools can come from a function, for example one that loads them from a tool server.
 * When that function fails, the run must fail on every engine before the provider is called,
 * instead of answering as if the agent had no tools.
 */
describeForAllEngines('AIMock loop scenario: agent tools that fail to load', engine => {
  const getMock = useLoopScenarioAimock();

  it.skipIf(engine === 'inngest' || engine === 'fs').each(['generate', 'stream'] as const)(
    '%s() fails instead of answering without tools',
    async method => {
      const llm = getMock();
      llm.on({ endpoint: 'chat' }, { content: 'I could not find any tools, so here is a guess.' });
      const events: TracingEvent[] = [];
      const observability = new Observability({
        configs: {
          default: {
            name: 'agent-tools-fail-to-load',
            serviceName: 'test',
            exporters: [
              {
                name: 'capture',
                exportTracingEvent: async event => void events.push(event),
                flush: async () => {},
                shutdown: async () => {},
              },
            ],
          },
        },
      });
      const { agent } = await createSharedAgent(llm, {
        engine,
        observability,
        tools: async () => {
          throw new Error('The CRM tool server is unreachable');
        },
      });

      await expect(agent[method]('Look up the latest order for ACME.', {})).rejects.toThrow(
        'The CRM tool server is unreachable',
      );

      expect(llm.getRequests()).toHaveLength(0);
      // A run that opened its trace before the tools failed closes it with the failure.
      const runSpans = (type: TracingEventType) =>
        events
          .filter(event => event.type === type && event.exportedSpan.type === SpanType.AGENT_RUN)
          .map(event => event.exportedSpan);
      expect(runSpans(TracingEventType.SPAN_ENDED).map(span => span.id)).toEqual(
        runSpans(TracingEventType.SPAN_STARTED).map(span => span.id),
      );
      for (const span of runSpans(TracingEventType.SPAN_ENDED)) {
        expect(span.errorInfo?.message).toContain('The CRM tool server is unreachable');
      }
    },
  );
});
