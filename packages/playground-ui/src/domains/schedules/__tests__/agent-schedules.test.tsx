// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentSchedule } from '../components/agent-schedule-format';
import { AgentSchedules } from '../components/agent-schedules';

const SCHEDULE: AgentSchedule = {
  id: 'agent_s1',
  agentId: 'a1',
  name: 'Threat sweep',
  prompt: 'Run the sweep',
  cron: '0 */4 * * *',
  timezone: 'UTC',
  status: 'active',
  nextFireAt: Date.parse('2099-01-01T04:00:00Z'),
  endAt: Date.parse('2099-02-01T00:00:00Z'),
  createdAt: 0,
  updatedAt: 0,
};

const actions = () => ({
  onCreate: vi.fn(async () => undefined),
  onToggle: vi.fn(async () => undefined),
  onRemove: vi.fn(async () => undefined),
});

describe('AgentSchedules', () => {
  it('shows each schedule with when it runs next, and no edits for a viewer', () => {
    render(<AgentSchedules schedules={[SCHEDULE]} canEdit={false} {...actions()} />);

    expect(screen.getByText('Threat sweep')).toBeTruthy();
    expect(screen.getByText('Every 4 hours')).toBeTruthy();
    expect(screen.getByText(/^Next /)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Schedule' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove schedule' })).toBeNull();
  });

  it('asks the host to create a repeating schedule', async () => {
    const props = actions();
    render(<AgentSchedules schedules={[]} canEdit emptyMessage="Nothing yet." {...props} />);

    expect(screen.getByText('Nothing yet.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Schedule' }));
    fireEvent.change(await screen.findByPlaceholderText(/threat sweep and report/), {
      target: { value: 'Run the sweep' },
    });
    expect(screen.getByText('Next runs')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Schedule' }).at(-1) as HTMLElement);

    await waitFor(() => expect(props.onCreate).toHaveBeenCalledTimes(1));
    expect(props.onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: 'Run the sweep', cron: '0 */4 * * *', endAt: expect.any(Number) }),
    );
  });

  it('pauses and removes a schedule', async () => {
    const props = actions();
    render(<AgentSchedules schedules={[SCHEDULE]} canEdit {...props} />);

    fireEvent.click(screen.getByRole('button', { name: 'Pause schedule' }));
    await waitFor(() => expect(props.onToggle).toHaveBeenCalledWith('agent_s1', 'pause'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove schedule' }));
    await waitFor(() => expect(props.onRemove).toHaveBeenCalledWith('agent_s1'));
  });
});
