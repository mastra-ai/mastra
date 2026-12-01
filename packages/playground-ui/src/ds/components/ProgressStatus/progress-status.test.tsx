// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProgressStatus } from './progress-status';

const steps = ['Creating the database…', 'Running migrations…', 'Almost there…'];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const said = () => screen.getByRole('status').textContent;

describe('ProgressStatus', () => {
  it('is a live region that says what is happening', () => {
    render(<ProgressStatus messages="Setting up Managed Agents…" />);

    expect(said()).toBe('Setting up Managed Agents…');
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

  it('loops through the messages in order', () => {
    render(<ProgressStatus messages={steps} intervalMs={1000} order="loop" />);

    advance(2000);
    expect(said()).toBe(steps[2]);
    advance(1000);
    expect(said()).toBe(steps[0]);
  });

  it('shuffles to another message after each interval, never repeating the one shown', () => {
    render(<ProgressStatus messages={steps} intervalMs={1000} order="shuffle" />);

    for (let tick = 0; tick < 20; tick++) {
      const before = said();
      advance(1000);
      expect(steps).toContain(said());
      expect(said()).not.toBe(before);
    }
  });

  it('starts a shuffle on the first message, so server and client render the same', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);

    render(<ProgressStatus messages={steps} order="shuffle" />);

    expect(said()).toBe(steps[0]);
  });

  it('starts a different list over from its first message', () => {
    const { rerender } = render(<ProgressStatus messages={steps} intervalMs={1000} />);
    advance(2000);
    expect(said()).toBe(steps[2]);

    const other = ['Queued…', 'Building…', 'Deploying…'];
    rerender(<ProgressStatus messages={other} intervalMs={1000} />);
    expect(said()).toBe(other[0]);
    advance(1000);
    expect(said()).toBe(other[1]);
  });

  it('keeps its place when the same messages come in a new array', () => {
    const { rerender } = render(<ProgressStatus messages={steps} intervalMs={1000} />);
    advance(1000);

    rerender(<ProgressStatus messages={[...steps]} intervalMs={1000} />);

    expect(said()).toBe(steps[1]);
  });

  it('follows a single message as it changes, so a real step can drive it', () => {
    const { rerender } = render(<ProgressStatus messages="Building…" />);

    rerender(<ProgressStatus messages="Deploying…" />);

    expect(said()).toBe('Deploying…');
  });

  it('shows a spinner unless the icon is left out or replaced', () => {
    const { container, rerender } = render(<ProgressStatus messages="Building…" />);
    expect(container.querySelector('svg[aria-label="Loading"]')).not.toBeNull();

    rerender(<ProgressStatus messages="Building…" icon={false} />);
    expect(container.querySelector('svg')).toBeNull();

    rerender(<ProgressStatus messages="Building…" icon={<svg data-testid="glyph" />} />);
    expect(screen.getByTestId('glyph')).toBeTruthy();
  });

  it('renders nothing when there are no messages', () => {
    const { container } = render(<ProgressStatus messages={[]} />);

    expect(container.innerHTML).toBe('');
  });
});
