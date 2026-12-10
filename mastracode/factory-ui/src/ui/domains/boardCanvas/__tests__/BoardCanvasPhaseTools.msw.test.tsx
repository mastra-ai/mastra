import { FACTORY_SESSION_TOOLS } from '@internal/factory-contract';
import { compileStoredBoard, storedBoardInputSchema } from '@mastra/factory/boards/stored-board';
import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { server } from '../../../../../e2e/ui/msw-server';
import { waitForMutationsIdle } from '../../../../../e2e/ui/render';
import { openPhase, serveSaves } from '../../boardConfig/__tests__/fixtures/canvas';
import {
  BOARD_URL,
  FACTORY_ID,
  renderAt,
  serveBoard,
  stubFactory,
} from '../../boardConfig/__tests__/fixtures/factory-app';
import { storedWorkBoard } from '../../boardConfig/__tests__/fixtures/work-board';

const CONFIG = `/factories/${FACTORY_ID}/work/config`;
const SOURCE_CONTROL = FACTORY_SESSION_TOOLS.filter(tool => tool.group === 'source_control').map(tool => tool.id);

const saveWork = () => serveSaves(BOARD_URL, body => storedWorkBoard({ ...body, revision: 2 }));

/** Work, with its Review phase granting `tools`. */
function workReviewGranting(tools: string[] | null) {
  return storedWorkBoard({
    phases: storedWorkBoard().board.phases.map(phase => (phase.key === 'pr-review' ? { ...phase, tools } : phase)),
  });
}

describe("Granting a phase's tools from the catalog", () => {
  it("shows the review tools Work's Review grants, and saves the one left after taking the other back", async () => {
    stubFactory();
    serveBoard(storedWorkBoard());
    const saved = saveWork();
    const user = userEvent.setup();
    const { client } = renderAt(CONFIG);

    const review = await openPhase('Review', user);
    const tools = within(review.getByRole('region', { name: 'Tools' }));
    // A group with a granted tool starts open.
    expect(await tools.findByRole('button', { name: `Source control: 2 of ${SOURCE_CONTROL.length}` })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(tools.getByRole('switch', { name: 'Review: reviews change requests' })).toBeChecked();
    await user.click(tools.getByRole('switch', { name: 'Review: requests reviewers' }));

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    const phases = saved.mock.calls[0][0].phases;
    expect(phases?.find(phase => phase.key === 'pr-review')?.tools).toEqual(['source_control_review_change_request']);
  });

  it('lets Review alone review change requests, and the server compiles it', async () => {
    stubFactory();
    serveBoard(workReviewGranting(null));
    const saved = saveWork();
    const user = userEvent.setup();
    const { client } = renderAt(CONFIG);

    const review = await openPhase('Review', user);
    const tools = within(review.getByRole('region', { name: 'Tools' }));
    await user.click(await tools.findByRole('button', { name: `Source control: 0 of ${SOURCE_CONTROL.length}` }));
    await user.click(tools.getByRole('switch', { name: 'Review: reviews change requests' }));
    expect(tools.getByRole('button', { name: `Source control: 1 of ${SOURCE_CONTROL.length}` })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    const phases = saved.mock.calls[0][0].phases;
    expect(phases?.find(phase => phase.key === 'pr-review')?.tools).toEqual(['source_control_review_change_request']);
    // Building keeps the grant it had.
    expect(phases?.find(phase => phase.key === 'execute')?.tools).toEqual(['source_control_create_change_request']);
    const compiled = compileStoredBoard(storedBoardInputSchema.parse({ key: 'work', name: 'Work', phases }));
    expect(compiled.phases['pr-review']).toMatchObject({ tools: ['source_control_review_change_request'] });
  });

  it("grants every tool of a group from the group's checkbox", async () => {
    stubFactory();
    serveBoard(workReviewGranting(null));
    const saved = saveWork();
    const user = userEvent.setup();
    const { client } = renderAt(CONFIG);

    const review = await openPhase('Review', user);
    const tools = within(review.getByRole('region', { name: 'Tools' }));
    const group = await tools.findByRole('checkbox', { name: 'Review: all source control tools' });
    expect(group).not.toBeChecked();
    await user.click(group);
    expect(group).toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    const reviewPhase = saved.mock.calls[0][0].phases.find(phase => phase.key === 'pr-review');
    expect(reviewPhase?.tools).toEqual(SOURCE_CONTROL);
  });

  it('shows a granted tool no session gets as not available, and takes it back', async () => {
    stubFactory();
    serveBoard(workReviewGranting(['deploy_preview']));
    const saved = saveWork();
    const user = userEvent.setup();
    const { client } = renderAt(CONFIG);

    const review = await openPhase('Review', user);
    const tools = within(review.getByRole('region', { name: 'Tools' }));
    expect(await tools.findByRole('button', { name: 'Not available: 1 of 1' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(tools.getByText('No session gets this tool now. Turn it off to stop granting it.')).toBeInTheDocument();
    await user.click(tools.getByRole('switch', { name: 'Review: deploy_preview' }));
    expect(tools.queryByRole('button', { name: /Not available/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    expect(saved.mock.calls[0][0].phases.find(phase => phase.key === 'pr-review')?.tools).toBeNull();
  });

  it("keeps a granted tool it couldn't check while the Connect tools failed to load", async () => {
    stubFactory();
    server.use(
      http.get('*/web/factory/tools', () =>
        HttpResponse.json({
          tools: FACTORY_SESSION_TOOLS,
          problem: "Couldn't resolve the Mastra Connect tools: Platform is down",
        }),
      ),
    );
    serveBoard(workReviewGranting(['linear_create_issue']));
    const saved = saveWork();
    const user = userEvent.setup();
    const { client } = renderAt(CONFIG);

    const review = await openPhase('Review', user);
    const tools = within(review.getByRole('region', { name: 'Tools' }));
    expect(await tools.findByText("Couldn't resolve the Mastra Connect tools: Platform is down")).toBeInTheDocument();
    expect(tools.getByRole('button', { name: 'Not checked: 1 of 1' })).toHaveAttribute('aria-expanded', 'true');
    expect(tools.queryByRole('button', { name: /Not available/ })).not.toBeInTheDocument();
    expect(tools.queryByText(/Turn it off to stop granting it/)).not.toBeInTheDocument();
    expect(
      tools.getByText("Couldn't check this tool while some tools failed to load. The grant stays."),
    ).toBeInTheDocument();

    // Another edit saves the grant untouched.
    await user.click(await tools.findByRole('button', { name: `Source control: 0 of ${SOURCE_CONTROL.length}` }));
    await user.click(tools.getByRole('switch', { name: 'Review: reviews change requests' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    expect(saved.mock.calls[0][0].phases.find(phase => phase.key === 'pr-review')?.tools).toEqual([
      'linear_create_issue',
      'source_control_review_change_request',
    ]);
  });
  it("groups Connect tools by the project's live connections, and flags a grant whose connection is gone", async () => {
    stubFactory();
    server.use(
      http.get('*/web/factory/tools', () =>
        HttpResponse.json({
          tools: [
            ...FACTORY_SESSION_TOOLS,
            { id: 'linear_create_issue', label: 'linear_create_issue', description: null, group: 'connect' },
            { id: 'slack_post_message', label: 'slack_post_message', description: null, group: 'connect' },
          ],
        }),
      ),
      http.get('*/web/integrations/platform/connect-tools', () =>
        HttpResponse.json({
          projectId: 'proj_1',
          toolsSource: 'default',
          connections: [
            {
              id: 'conn-linear',
              integrationId: 'linear',
              providerName: 'Linear',
              logoUrl: null,
              accountLabel: null,
              status: 'active',
            },
            {
              id: 'conn-slack',
              integrationId: 'slack',
              providerName: 'Slack',
              logoUrl: null,
              accountLabel: null,
              status: 'needs_reauth',
            },
          ],
        }),
      ),
    );
    serveBoard(workReviewGranting(['slack_post_message']));
    const saved = saveWork();
    const user = userEvent.setup();
    const { client } = renderAt(CONFIG);

    const review = await openPhase('Review', user);
    const tools = within(review.getByRole('region', { name: 'Tools' }));
    expect(await tools.findByRole('button', { name: 'Linear: 0 of 1' })).toBeInTheDocument();
    // Slack needs reconnecting, so sessions don't get its tools: no group, and the grant shows as not available.
    expect(tools.queryByRole('button', { name: /^Slack:/ })).not.toBeInTheDocument();
    expect(tools.queryByRole('button', { name: /^Mastra Connect:/ })).not.toBeInTheDocument();
    expect(tools.getByRole('button', { name: 'Not available: 1 of 1' })).toHaveAttribute('aria-expanded', 'true');

    await user.click(tools.getByRole('button', { name: 'Linear: 0 of 1' }));
    await user.click(tools.getByRole('switch', { name: 'Review: linear_create_issue' }));
    await user.click(tools.getByRole('switch', { name: 'Review: slack_post_message' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    expect(saved.mock.calls[0][0].phases.find(phase => phase.key === 'pr-review')?.tools).toEqual([
      'linear_create_issue',
    ]);
  });
});
