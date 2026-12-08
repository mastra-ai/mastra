// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnalyzeObservationsButton } from '../analyze-observations-button';
import { MessagesProgressBar } from '../messages-progress-bar';
import { ObservationalMemoryDisabled } from '../observational-memory-disabled';
import { ObservationalMemoryError } from '../observational-memory-error';
import { ObservationalMemoryProgress } from '../observational-memory-progress';
import { ObservationalMemorySection } from '../observational-memory-section';
import { ObservationalMemorySkeleton } from '../observational-memory-skeleton';
import { ObservationsProgressBar } from '../observations-progress-bar';

const noSettings = { model: undefined, routing: undefined, baseThreshold: undefined };

afterEach(cleanup);

describe('ObservationalMemorySection', () => {
  it('shows how full each observation window is, with the tokens behind it', () => {
    render(
      <ObservationalMemorySection>
        <ObservationalMemoryProgress>
          <MessagesProgressBar
            tokens={14_200}
            threshold={30_000}
            isObserving={false}
            settings={noSettings}
            totalBudget={0}
          />
          <ObservationsProgressBar
            tokens={4_500}
            threshold={6_000}
            isReflecting={false}
            settings={noSettings}
            totalBudget={0}
          />
        </ObservationalMemoryProgress>
      </ObservationalMemorySection>,
    );

    expect(screen.getByRole('heading', { name: 'Observational Memory' })).toBeTruthy();
    expect(screen.getAllByText('47%').length).toBeGreaterThan(0);
    expect(screen.getAllByText('75%').length).toBeGreaterThan(0);
    expect(screen.getByText('14.2k')).toBeTruthy();
    expect(screen.getByText('/30.0k')).toBeTruthy();
    expect(screen.getByText('4.5k')).toBeTruthy();
    expect(screen.getByText('/6.0k')).toBeTruthy();
  });

  it('describes the model routing of each role in its settings tooltip', () => {
    const routing = [
      { upTo: 10_000, model: 'openai/gpt-4o-mini' },
      { upTo: 100_000, model: 'openai/gpt-4o' },
    ];
    render(
      <ObservationalMemoryProgress>
        <MessagesProgressBar
          tokens={1_000}
          threshold={30_000}
          isObserving={false}
          settings={{ model: 'Auto (tiered)', routing, baseThreshold: undefined }}
          totalBudget={0}
        />
        <ObservationsProgressBar
          tokens={1_000}
          threshold={6_000}
          isReflecting={false}
          settings={{ model: 'openai/gpt-4o', routing: undefined, baseThreshold: undefined }}
          totalBudget={0}
        />
      </ObservationalMemoryProgress>,
    );

    expect(
      screen.getByRole('button', {
        name: 'Observer settings',
        description: /Model: Auto \(tiered\).*≤10\.0k → openai\/gpt-4o-mini.*≤100k → openai\/gpt-4o/,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: 'Reflector settings',
        description: /Model: openai\/gpt-4o.*Threshold: 6\.0k/,
      }),
    ).toBeTruthy();
  });

  it('shows the observer at work once the message window is full', () => {
    render(
      <ObservationalMemoryProgress>
        <MessagesProgressBar tokens={30_000} threshold={30_000} isObserving settings={noSettings} totalBudget={0} />
        <ObservationsProgressBar tokens={6_000} threshold={6_000} isReflecting settings={noSettings} totalBudget={0} />
      </ObservationalMemoryProgress>,
    );

    expect(screen.getAllByText(/observing/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/reflecting/).length).toBeGreaterThan(0);
  });

  it('marks a window filled past its own threshold in an adaptive budget', () => {
    render(
      <ObservationalMemoryProgress>
        <MessagesProgressBar
          tokens={20_000}
          threshold={20_000}
          isObserving={false}
          settings={{ model: undefined, routing: undefined, baseThreshold: 30_000 }}
          totalBudget={50_000}
        />
      </ObservationalMemoryProgress>,
    );

    expect(screen.getAllByText('adaptive').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Observer settings', description: /Mode: Adaptive/ })).toBeTruthy();
  });

  it('opens the observation analysis from its button', () => {
    const onClick = vi.fn<() => void>();
    render(<AnalyzeObservationsButton onClick={onClick} />);

    fireEvent.click(screen.getByRole('button', { name: 'Analyze observations' }));

    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe('ObservationalMemoryDisabled', () => {
  it('explains how to turn observational memory on', () => {
    render(<ObservationalMemoryDisabled />);

    expect(screen.getByText(/Observational Memory is not enabled for this agent/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Learn about Observational Memory' }).getAttribute('href')).toBe(
      'https://mastra.ai/en/docs/memory/observational-memory',
    );
  });
});

describe('ObservationalMemorySkeleton', () => {
  it('holds the place of the section while it loads', () => {
    render(<ObservationalMemorySkeleton />);

    expect(screen.getByTestId('observational-memory-skeleton')).toBeTruthy();
  });
});

describe('ObservationalMemoryError', () => {
  it('says the section could not load and loads it again on Retry', async () => {
    const onRetry = vi.fn(() => Promise.resolve());
    render(<ObservationalMemoryError onRetry={onRetry} />);

    expect(within(screen.getByRole('alert')).getByText('Unable to load observational memory')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(onRetry).toHaveBeenCalledTimes(1));
  });
});
