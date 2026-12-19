// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProgressStatus } from './progress-status';

const steps = ['Setting up…', 'Creating storage…', 'Almost ready…'];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const said = () => screen.getByRole('status').textContent;

describe('ProgressStatus', () => {
  it('is a live region that says what is happening', () => {
    render(<ProgressStatus messages="Setting up…" />);

    expect(said()).toBe('Setting up…');
  });

  it('goes through the messages in order and stays on the last', () => {
    render(<ProgressStatus messages={steps} intervalMs={1000} />);

    expect(said()).toBe(steps[0]);
    advance(1000);
    expect(said()).toBe(steps[1]);
    advance(1000);
    expect(said()).toBe(steps[2]);
    advance(5000);
    expect(said()).toBe(steps[2]);
  });

  it('follows a single message as it changes, so a real step can drive it', () => {
    const { rerender } = render(<ProgressStatus messages="Building…" />);

    rerender(<ProgressStatus messages="Deploying…" />);

    expect(said()).toBe('Deploying…');
  });

  it('starts a different list over from its first message', () => {
    const { rerender } = render(<ProgressStatus messages={steps} intervalMs={1000} />);
    advance(2000);

    const other = ['Queued…', 'Building…', 'Deploying…'];
    rerender(<ProgressStatus messages={other} intervalMs={1000} />);
    expect(said()).toBe(other[0]);
    advance(1000);
    expect(said()).toBe(other[1]);
  });

  it('starts a list over when it comes back after another one', () => {
    const other = ['Queued…', 'Building…'];
    const { rerender } = render(<ProgressStatus messages={steps} intervalMs={1000} />);
    advance(2000);
    expect(said()).toBe(steps[2]);

    rerender(<ProgressStatus messages={other} intervalMs={1000} />);
    rerender(<ProgressStatus messages={steps} intervalMs={1000} />);

    expect(said()).toBe(steps[0]);
  });

  it('keeps its place when the same messages come in a new array', () => {
    const { rerender } = render(<ProgressStatus messages={steps} intervalMs={1000} />);
    advance(1000);

    rerender(<ProgressStatus messages={[...steps]} intervalMs={1000} />);

    expect(said()).toBe(steps[1]);
  });

  it('shows a spinner', () => {
    const { container } = render(<ProgressStatus messages="Setting up…" />);

    expect(container.querySelector('svg[aria-label="Loading"]')).not.toBeNull();
  });

  it('renders nothing when there are no messages', () => {
    const { container } = render(<ProgressStatus messages={[]} />);

    expect(container.innerHTML).toBe('');
  });
});
