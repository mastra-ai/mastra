// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { TraceSummaryDescription } from '../trace-summary-description';

afterEach(cleanup);

const rootSpan = {
  entityId: 'weather-agent',
  entityName: 'Weather Agent',
  entityType: 'agent',
  startedAt: new Date(2026, 5, 1, 17, 9, 59, 665),
  endedAt: new Date(2026, 5, 1, 17, 10, 45, 966),
};

describe('TraceSummaryDescription', () => {
  it('shows the start time with full precision on hover and the duration next to it', async () => {
    render(<TraceSummaryDescription rootSpan={rootSpan} />);

    const startedAt = screen.getByText(
      new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(rootSpan.startedAt),
    );
    expect(screen.getByText('46.3s')).not.toBeNull();

    fireEvent.focus(startedAt);
    expect((await screen.findByRole('tooltip')).textContent).toBe(
      `Started at ${new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 }).format(rootSpan.startedAt)}`,
    );
  });

  it('shows the readable entity type in a tooltip', async () => {
    render(<TraceSummaryDescription rootSpan={rootSpan} />);

    const entity = screen.getByText('Weather Agent').closest('[tabindex]');
    assert(entity);
    fireEvent.focus(entity);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Agent');
  });

  it.each([
    ['Success', rootSpan],
    ['Running', { ...rootSpan, endedAt: null }],
    ['Error', { ...rootSpan, error: { message: 'boom' } }],
    // A run its runtime stopped ends without an error; its recorded outcome says how it ended. (OBS-974)
    ['Blocked', { ...rootSpan, outcome: 'blocked', stopReason: 'guardrail' }],
    ['Limit', { ...rootSpan, outcome: 'limit', stopReason: 'max_steps' }],
    // An outcome it does not know reads as recorded, even one named like an object key.
    ['__proto__', { ...rootSpan, outcome: '__proto__' }],
    ['toString', { ...rootSpan, outcome: 'toString' }],
  ])('shows the trace as %s', (label, span) => {
    render(<TraceSummaryDescription rootSpan={span} />);

    expect(screen.getByLabelText('Trace status').textContent).toBe(label);
  });

  it('opens the entity through onOpenEntity', () => {
    const onOpenEntity = vi.fn();
    render(<TraceSummaryDescription rootSpan={rootSpan} onOpenEntity={onOpenEntity} />);

    fireEvent.click(screen.getByRole('button', { name: /Weather Agent/ }));

    expect(onOpenEntity).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('renders the entity name as plain text without onOpenEntity', () => {
    render(<TraceSummaryDescription rootSpan={rootSpan} />);

    expect(screen.queryByRole('button', { name: /Weather Agent/ })).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('falls back to the entity id when the entity has no name', () => {
    render(<TraceSummaryDescription rootSpan={{ ...rootSpan, entityName: '' }} />);

    expect(screen.getByText('weather-agent')).not.toBeNull();
  });

  it('titles multi-word entity types in the tooltip', async () => {
    render(<TraceSummaryDescription rootSpan={{ ...rootSpan, entityType: 'workflow_run' }} />);

    const entity = screen.getByText('Weather Agent').closest('[tabindex]');
    assert(entity);
    fireEvent.focus(entity);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Workflow Run');
  });

  it('shows input tokens, output tokens, and estimated cost inline with tooltip labels', async () => {
    render(
      <TraceSummaryDescription
        rootSpan={rootSpan}
        usage={{ inputTokens: 1200, outputTokens: 345, estimatedCost: 0.001, costUnit: 'usd' }}
      />,
    );

    expect(screen.getByText('1.2K')).not.toBeNull();
    expect(screen.getByText('345')).not.toBeNull();
    expect(screen.getByText('<$0.01')).not.toBeNull();

    fireEvent.focus(screen.getByLabelText('Input tokens'));
    expect((await screen.findByRole('tooltip')).textContent).toBe('Input tokens');
  });

  // The stats sit right under the trace panel's header: a tooltip above them would cover its title and actions.
  describe('when the reader opens the tooltip of a timing, token or cost figure', () => {
    const usage = { inputTokens: 1200, outputTokens: 345, estimatedCost: 0.001, costUnit: 'usd' };
    const startedAtLabel = `Started at ${new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 }).format(rootSpan.startedAt)}`;

    it.each([startedAtLabel, 'Duration 46.301 s', 'Input tokens', 'Output tokens', 'Estimated cost'])(
      'shows "%s" below the figure',
      async label => {
        render(<TraceSummaryDescription rootSpan={rootSpan} usage={usage} />);

        fireEvent.focus(screen.getByLabelText(label));

        const tooltip = await screen.findByRole('tooltip');
        expect(tooltip.textContent).toBe(label);
        expect(tooltip.getAttribute('data-side')).toBe('bottom');
      },
    );
  });

  it('leaves out the entity block when the span never carried one', () => {
    render(<TraceSummaryDescription rootSpan={{ startedAt: rootSpan.startedAt, endedAt: rootSpan.endedAt }} />);

    expect(screen.queryByText('Agent')).toBeNull();
    expect(
      screen.getByText(
        new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(rootSpan.startedAt),
      ),
    ).not.toBeNull();
  });

  it('shows no duration while the trace is still running', () => {
    render(<TraceSummaryDescription rootSpan={{ ...rootSpan, endedAt: null }} />);

    expect(screen.queryByText('46.3s')).toBeNull();
    expect(
      screen.getByText(
        new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(rootSpan.startedAt),
      ),
    ).not.toBeNull();
  });
});
