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
const REVIEW_TOOLS = ['source_control_review_change_request', 'source_control_request_reviewers'];
const WORKING = storedWorkBoard()
  .board.phases.filter(phase => phase.kind === 'working')
  .map(phase => phase.key);

const saveWork = () => serveSaves(BOARD_URL, body => storedWorkBoard({ ...body, revision: 2 }));

/** Work, with its Review phase granting `tools`. */
function workReviewGranting(tools: string[] | null) {
  return storedWorkBoard({
    phases: storedWorkBoard().board.phases.map(phase => (phase.key === 'pr-review' ? { ...phase, tools } : phase)),
  });
}

describe("Granting a phase's tools from the catalog", () => {
  it('shows every tool Building may call, and lets Building review change requests next to Review', async () => {
    stubFactory();
    serveBoard(storedWorkBoard());
    const saved = saveWork();
    const user = userEvent.setup();
    const { client } = renderAt(CONFIG);

    const building = await openPhase('Building', user);
    const tools = within(building.getByRole('region', { name: 'Tools' }));
    // Building may call every source control tool but the two Review grants.
    expect(
      await tools.findByRole('button', {
        name: `Source control: ${SOURCE_CONTROL.length - 2} of ${SOURCE_CONTROL.length}`,
      }),
    ).toHaveAttribute('aria-expanded', 'true');
    const create = tools.getByRole('switch', { name: 'Building: opens change requests' });
    expect(create).toBeChecked();
    // Only Building may open change requests, so its switch can't take the tool from every phase.
    expect(create).toBeDisabled();
    expect(tools.getByRole('switch', { name: 'Building: merges change requests' })).toBeChecked();
    expect(tools.getByRole('switch', { name: 'Building: reviews change requests' })).not.toBeChecked();
    expect(tools.getAllByText('Only in Review')).toHaveLength(2);

    await user.click(tools.getByRole('switch', { name: 'Building: reviews change requests' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    const phases = saved.mock.calls[0][0].phases;
    expect(phases?.find(phase => phase.key === 'execute')?.tools).toEqual([
      'source_control_create_change_request',
      'source_control_hand_off_change_request',
      'source_control_review_change_request',
    ]);
    expect(phases?.find(phase => phase.key === 'pr-review')?.tools).toEqual(REVIEW_TOOLS);
  });

  it('keeps a tool from Review by granting it to every other working phase, and the server compiles it', async () => {
    stubFactory();
    serveBoard(workReviewGranting(null));
    const saved = saveWork();
    const user = userEvent.setup();
    const { client } = renderAt(CONFIG);

    const review = await openPhase('Review', user);
    const tools = within(review.getByRole('region', { name: 'Tools' }));
    const merge = await tools.findByRole('switch', { name: 'Review: merges change requests' });
    expect(merge).toBeChecked();
    await user.click(merge);
    // Building alone opens and hands off change requests, and now Review keeps merging from itself.
    expect(
      tools.getByRole('button', { name: `Source control: ${SOURCE_CONTROL.length - 3} of ${SOURCE_CONTROL.length}` }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    const phases = saved.mock.calls[0][0].phases;
    expect(phases?.find(phase => phase.key === 'pr-review')?.tools ?? null).toBeNull();
    for (const key of WORKING.filter(key => key !== 'pr-review')) {
      expect(phases?.find(phase => phase.key === key)?.tools).toContain('source_control_merge_change_request');
    }
    const compiled = compileStoredBoard(storedBoardInputSchema.parse({ key: 'work', name: 'Work', phases }));
    expect(compiled.phases.execute).toMatchObject({
      tools: [
        'source_control_create_change_request',
        'source_control_hand_off_change_request',
        'source_control_merge_change_request',
      ],
    });
  });

  it("gives a phase every tool of a group from the group's checkbox", async () => {
    stubFactory();
    serveBoard(storedWorkBoard());
    const saved = saveWork();
    const user = userEvent.setup();
    const { client } = renderAt(CONFIG);

    const building = await openPhase('Building', user);
    const tools = within(building.getByRole('region', { name: 'Tools' }));
    const group = await tools.findByRole('checkbox', { name: 'Building: all source control tools' });
    expect(group).toHaveAttribute('aria-checked', 'mixed');
    await user.click(group);
    expect(group).toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    const phases = saved.mock.calls[0][0].phases;
    // Review's two tools were the ones Building couldn't call; now both phases grant them.
    expect([...(phases.find(phase => phase.key === 'execute')?.tools ?? [])].sort()).toEqual(
      ['source_control_create_change_request', 'source_control_hand_off_change_request', ...REVIEW_TOOLS].sort(),
    );
    expect(phases.find(phase => phase.key === 'pr-review')?.tools).toEqual(REVIEW_TOOLS);
  });

  it('never makes Review the self-review from its switches', async () => {
    stubFactory();
    serveBoard(workReviewGranting(null));
    const user = userEvent.setup();
    renderAt(CONFIG);

    const review = await openPhase('Review', user);
    const tools = within(review.getByRole('region', { name: 'Tools' }));
    // Granting Review the create tool would make the pull request review the self-review.
    const create = await tools.findByRole('switch', { name: 'Review: opens change requests' });
    expect(create).not.toBeChecked();
    expect(create).toBeDisabled();
    expect(tools.getByText(/would move which phase is the self-review or the pull request review/)).toBeInTheDocument();
  });

  it("keeps a phase's exit tool on, even when the group's checkbox turns the rest off", async () => {
    stubFactory();
    serveBoard(
      storedWorkBoard({
        phases: storedWorkBoard().board.phases.map(phase =>
          phase.key === 'pr-review'
            ? { ...phase, tools: null, exitTool: { ...phase.exitTool, id: 'source_control_create_change_request' } }
            : phase.key === 'execute'
              ? { ...phase, tools: ['source_control_create_change_request'] }
              : phase,
        ),
      }),
    );
    const saved = saveWork();
    const user = userEvent.setup();
    const { client } = renderAt(CONFIG);

    const review = await openPhase('Review', user);
    const tools = within(review.getByRole('region', { name: 'Tools' }));
    // Building alone grants opening change requests, but it's Review's exit tool, so Review calls it.
    const create = await tools.findByRole('switch', { name: 'Review: opens change requests' });
    expect(create).toBeChecked();
    expect(create).toBeDisabled();
    expect(tools.getByText("This phase's exit tool, so it can always call it.")).toBeInTheDocument();

    const group = tools.getByRole('checkbox', { name: 'Review: all source control tools' });
    expect(group).toBeChecked();
    await user.click(group);
    expect(create).toBeChecked();
    expect(tools.getByRole('switch', { name: 'Review: merges change requests' })).not.toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    const phases = saved.mock.calls[0][0].phases;
    expect(phases.find(phase => phase.key === 'pr-review')?.tools ?? null).toBeNull();
    expect(phases.find(phase => phase.key === 'execute')?.tools).toContain('source_control_merge_change_request');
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
    await user.click(tools.getByRole('switch', { name: 'Review: merges change requests' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    expect(saved.mock.calls[0][0].phases.find(phase => phase.key === 'pr-review')?.tools).toEqual([
      'linear_create_issue',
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
    // No phase grants the Linear tool, so Review may call it.
    expect(await tools.findByRole('button', { name: 'Linear: 1 of 1' })).toBeInTheDocument();
    // Slack needs reconnecting, so sessions don't get its tools: no group, and the grant shows as not available.
    expect(tools.queryByRole('button', { name: /^Slack:/ })).not.toBeInTheDocument();
    expect(tools.queryByRole('button', { name: /^Mastra Connect:/ })).not.toBeInTheDocument();
    expect(tools.getByRole('button', { name: 'Not available: 1 of 1' })).toHaveAttribute('aria-expanded', 'true');

    await user.click(tools.getByRole('switch', { name: 'Review: linear_create_issue' }));
    await user.click(tools.getByRole('switch', { name: 'Review: slack_post_message' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitForMutationsIdle(client);
    const phases = saved.mock.calls[0][0].phases;
    expect(phases.find(phase => phase.key === 'pr-review')?.tools ?? null).toBeNull();
    expect(phases.find(phase => phase.key === 'execute')?.tools).toContain('linear_create_issue');
  });
  it('groups custom tools a connection owns under that connection, keeping the rest as custom tools', async () => {
    stubFactory();
    server.use(
      http.get('*/web/factory/tools', () =>
        HttpResponse.json({
          tools: [
            ...FACTORY_SESSION_TOOLS,
            { id: 'deploy_preview', label: 'deploy_preview', description: null, group: 'custom' },
            { id: 'jira_create_issue', label: 'jira_create_issue', description: null, group: 'custom' },
            { id: 'jira_search', label: 'jira_search', description: null, group: 'custom' },
          ],
        }),
      ),
      http.get('*/web/integrations/platform/connect-tools', () =>
        HttpResponse.json({
          projectId: 'proj_1',
          toolsSource: 'custom',
          connections: [
            {
              id: 'conn-jira',
              integrationId: 'jira',
              providerName: 'Jira',
              logoUrl: null,
              accountLabel: null,
              status: 'active',
            },
          ],
        }),
      ),
    );
    serveBoard(workReviewGranting(null));
    const user = userEvent.setup();
    renderAt(CONFIG);

    const review = await openPhase('Review', user);
    const tools = within(review.getByRole('region', { name: 'Tools' }));
    expect(await tools.findByRole('button', { name: 'Jira: 2 of 2' })).toBeInTheDocument();
    expect(tools.getByRole('button', { name: 'Custom tools: 1 of 1' })).toBeInTheDocument();
  });
});
