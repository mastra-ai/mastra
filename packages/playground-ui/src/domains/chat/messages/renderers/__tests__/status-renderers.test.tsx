// @vitest-environment jsdom
import type { MastraDBMessage } from '@mastra/react';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ErrorStatusRenderer, TripwireStatusRenderer, WarningStatusRenderer } from '../status-renderers';
import { GatewayCreditsProvider } from '@/domains/llm/gateway-credits';

const message = {
  id: 'm1',
  role: 'assistant',
  createdAt: new Date(),
  content: { format: 2, parts: [] },
} satisfies MastraDBMessage;

describe('messageStatusRenderers', () => {
  it('renders the error notice', () => {
    const { getByText } = render(
      <>
        <ErrorStatusRenderer text="boom" message={message} />
      </>,
    );
    expect(getByText('Error')).not.toBeNull();
    expect(getByText('boom')).not.toBeNull();
  });

  it('names a run the Mastra Gateway refused for credits and offers to add them', () => {
    const refused = {
      ...message,
      content: { ...message.content, metadata: { status: 'error', errorKind: 'gateway_credits' } },
    };
    const { getByText, getByRole } = render(
      <GatewayCreditsProvider
        credits={{ outOfCredits: true, addCreditsUrl: 'https://projects.mastra.ai/add-credits/org1' }}
      >
        <ErrorStatusRenderer text="You don't have inference credits left." message={refused} />
      </GatewayCreditsProvider>,
    );
    expect(getByText('Out of Mastra Gateway credits')).not.toBeNull();
    expect(getByRole('link', { name: 'Add credits' }).getAttribute('href')).toBe(
      'https://projects.mastra.ai/add-credits/org1',
    );
  });

  it('renders the warning notice', () => {
    const { getByText } = render(
      <>
        <WarningStatusRenderer text="careful" message={message} />
      </>,
    );
    expect(getByText('Warning')).not.toBeNull();
    expect(getByText('careful')).not.toBeNull();
  });

  it('forwards tripwire metadata to the tripwire notice', () => {
    const { getByText } = render(
      <>
        <TripwireStatusRenderer
          text="blocked"
          tripwire={{ processorId: 'guard', reason: 'blocked' }}
          message={message}
        />
      </>,
    );
    expect(getByText('blocked')).not.toBeNull();
  });
});
