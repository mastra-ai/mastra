import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentObservationalMemory } from '../agent-observational-memory';
import {
  observationalMemoryOffStatus,
  observationalMemoryOnStatus,
  observationalMemoryWithRecord,
  routedObservationalMemoryConfig,
} from './fixtures/memory';
import {
  ObservationalMemoryProvider,
  useObservationalMemoryContext,
} from '@/domains/agents/context/agent-observational-memory-context';
import { MemoryTimelineProvider, useMemoryTimeline } from '@/domains/agents/context/memory-timeline-context';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';
const AGENT_ID = 'chef-agent';
const THREAD_ID = 'real-thread';

// Exposes what the page's providers hold, the way the chat and the timeline panel read them.
let streamState: ReturnType<typeof useObservationalMemoryContext> | undefined;
let timeline: ReturnType<typeof useMemoryTimeline> | undefined;
function ProvidersProbe() {
  streamState = useObservationalMemoryContext();
  timeline = useMemoryTimeline();
  return null;
}

function registerHandlers({
  status = () => HttpResponse.json(observationalMemoryOnStatus),
  observationalMemory = () => HttpResponse.json(observationalMemoryWithRecord),
}: {
  status?: () => Response | Promise<Response>;
  observationalMemory?: () => Response | Promise<Response>;
} = {}) {
  server.use(
    http.get(`${BASE_URL}/api/memory/config`, () => HttpResponse.json(routedObservationalMemoryConfig)),
    http.get(`${BASE_URL}/api/memory/status`, status),
    http.get(`${BASE_URL}/api/memory/observational-memory`, observationalMemory),
  );
}

function renderSection({ mounted = true }: { mounted?: boolean } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (showSection: boolean) => (
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <ObservationalMemoryProvider>
          <MemoryTimelineProvider>
            <ProvidersProbe />
            {showSection ? (
              <AgentObservationalMemory agentId={AGENT_ID} resourceId={AGENT_ID} threadId={THREAD_ID} />
            ) : undefined}
          </MemoryTimelineProvider>
        </ObservationalMemoryProvider>
      </QueryClientProvider>
    </MastraReactProvider>
  );
  const view = render(tree(mounted));
  return { ...view, mountSection: () => view.rerender(tree(true)) };
}

afterEach(() => {
  cleanup();
  streamState = undefined;
  timeline = undefined;
});

describe('AgentObservationalMemory', () => {
  it('holds the place of the section until the memory status arrives', async () => {
    let release: () => void = () => {};
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    registerHandlers({
      status: async () => {
        await released;
        return HttpResponse.json(observationalMemoryOnStatus);
      },
    });

    renderSection();

    expect(screen.getByTestId('observational-memory-skeleton')).not.toBeNull();
    release();
    expect(await screen.findByRole('heading', { name: 'Observational Memory' })).not.toBeNull();
    expect(screen.queryByTestId('observational-memory-skeleton')).toBeNull();
  });

  it('shows how full each window is, from the record and the agent configuration', async () => {
    registerHandlers();

    renderSection();

    expect(await screen.findByText('14.2k')).not.toBeNull();
    expect(screen.getByText('/30.0k')).not.toBeNull();
    expect(screen.getByText('4.5k')).not.toBeNull();
    expect(screen.getByText('/6.0k')).not.toBeNull();
    expect(
      screen.getByRole('button', {
        name: 'Observer settings',
        description: /Model: Auto \(tiered\).*≤10\.0k → openai\/gpt-4o-mini.*≤100k → openai\/gpt-4o/,
      }),
    ).not.toBeNull();
    expect(
      screen.getByRole('button', { name: 'Reflector settings', description: /Model: openai\/gpt-4o/ }),
    ).not.toBeNull();
  });

  it('explains how to turn observational memory on when the agent has it off', async () => {
    const onObservationalMemory = vi.fn<() => void>();
    registerHandlers({
      status: () => HttpResponse.json(observationalMemoryOffStatus),
      observationalMemory: () => {
        onObservationalMemory();
        return HttpResponse.json(observationalMemoryWithRecord);
      },
    });

    renderSection();

    expect(await screen.findByText(/Observational Memory is not enabled for this agent/)).not.toBeNull();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(onObservationalMemory).not.toHaveBeenCalled();
  });

  it('says the section could not load when the memory status fails, and loads it again on Retry', async () => {
    let failing = true;
    registerHandlers({
      status: () =>
        failing
          ? HttpResponse.json({ error: 'Storage unavailable' }, { status: 500 })
          : HttpResponse.json(observationalMemoryOnStatus),
    });

    renderSection();

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Unable to load observational memory')).not.toBeNull();

    failing = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('14.2k')).not.toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says the section could not load when the observations fail, and loads them again on Retry', async () => {
    let failing = true;
    registerHandlers({
      observationalMemory: () =>
        failing
          ? HttpResponse.json({ error: 'Storage unavailable' }, { status: 500 })
          : HttpResponse.json(observationalMemoryWithRecord),
    });

    renderSection();

    const alert = await screen.findByRole('alert');
    failing = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('14.2k')).not.toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('opens and closes the observation analysis from Analyze observations', async () => {
    registerHandlers();

    renderSection();

    fireEvent.click(await screen.findByRole('button', { name: 'Analyze observations' }));
    await waitFor(() => expect(timeline?.isPanelOpen).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'Analyze observations' }));
    await waitFor(() => expect(timeline?.isPanelOpen).toBe(false));
  });

  it('keeps what the stream reported when the section opens mid-run', async () => {
    registerHandlers();
    const { mountSection } = renderSection({ mounted: false });
    act(() => {
      streamState?.setIsObservingFromStream(true);
      streamState?.markCycleIdActivated('cycle-1');
    });

    mountSection();

    expect(await screen.findByText('14.2k')).not.toBeNull();
    expect(streamState?.isObservingFromStream).toBe(true);
    expect(streamState?.activatedCycleIds.has('cycle-1')).toBe(true);
  });

  it('polls the observations while the stream reports observing', async () => {
    const onObservationalMemory = vi.fn<() => void>();
    registerHandlers({
      observationalMemory: () => {
        onObservationalMemory();
        return HttpResponse.json(observationalMemoryWithRecord);
      },
    });

    renderSection();
    await screen.findByText('14.2k');
    const fetchesBeforeRun = onObservationalMemory.mock.calls.length;

    act(() => streamState?.setIsObservingFromStream(true));

    await waitFor(() => expect(onObservationalMemory.mock.calls.length).toBeGreaterThan(fetchesBeforeRun), {
      timeout: 3000,
    });
  });
});
