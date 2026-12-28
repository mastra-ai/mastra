// @vitest-environment jsdom
import type { FactoryCatalogTool } from '@internal/factory-contract';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { catalogGroups, grantSummary, groupSelection, toggleGroup } from './tool-catalog';
import { ToolCatalogPicker } from './tool-catalog-picker';

afterEach(cleanup);

const catalog: FactoryCatalogTool[] = [
  {
    id: 'source_control_create_change_request',
    label: 'Opens change requests',
    description: null,
    group: 'source_control',
  },
  {
    id: 'source_control_review_change_request',
    label: 'Reviews change requests',
    description: null,
    group: 'source_control',
  },
  { id: 'factory_list_work_items', label: 'Lists cards', description: null, group: 'factory' },
  { id: 'deploy_preview', label: 'deploy_preview', description: 'Deploy a preview.', group: 'custom' },
  { id: 'linear_create_issue', label: 'linear_create_issue', description: null, group: 'connect' },
  { id: 'slack_post', label: 'slack_post', description: null, group: 'connect' },
];

describe('catalogGroups', () => {
  it('groups by source, Connect tools by the connection their name starts with, then granted ids it lacks', () => {
    const groups = catalogGroups(catalog, {
      granted: ['deploy_preview', 'removed_tool'],
      connections: [{ integrationId: 'linear', name: 'Linear' }],
    });
    expect(groups.map(group => [group.label, group.tools.map(tool => tool.id)])).toEqual([
      ['Source control', ['source_control_create_change_request', 'source_control_review_change_request']],
      ['Factory', ['factory_list_work_items']],
      ['Custom tools', ['deploy_preview']],
      ['Linear', ['linear_create_issue']],
      ['Not available', ['removed_tool']],
    ]);
    expect(groups.at(-1)?.tools[0]).toMatchObject({ unavailable: true });
  });

  it('puts Connect tools in one group when the connections are unknown', () => {
    expect(
      catalogGroups(catalog)
        .find(group => group.key === 'connect')
        ?.tools.map(tool => tool.id),
    ).toEqual(['linear_create_issue', 'slack_post']);
  });

  it('shows a granted Connect tool whose connection is gone as not available, so it can be taken back', () => {
    const groups = catalogGroups(catalog, {
      granted: ['slack_post'],
      connections: [{ integrationId: 'linear', name: 'Linear' }],
    });
    expect(groups.at(-1)).toMatchObject({ label: 'Not available', tools: [{ id: 'slack_post', unavailable: true }] });
  });

  it('lists each Factory integration under its own name, after Factory and before custom tools', () => {
    const groups = catalogGroups([
      ...catalog,
      {
        id: 'linear_update_issue',
        label: 'linear_update_issue',
        description: null,
        group: 'integration',
        integrationId: 'linear',
        integrationName: 'Linear',
      },
      {
        id: 'github_subscribe_pull_request',
        label: 'github_subscribe_pull_request',
        description: null,
        group: 'integration',
        integrationId: 'github',
        integrationName: 'GitHub',
      },
    ]);
    expect(groups.slice(1, 5).map(group => [group.key, group.label])).toEqual([
      ['factory', 'Factory'],
      ['integration:linear', 'Linear'],
      ['integration:github', 'GitHub'],
      ['custom', 'Custom tools'],
    ]);
  });

  it('gives a Connect connection whose id has dashes the tools named with underscores', () => {
    const groups = catalogGroups(
      [{ id: 'google_drive_search', label: 'google_drive_search', description: null, group: 'connect' }],
      { connections: [{ integrationId: 'google-drive', name: 'Google Drive' }] },
    );
    expect(groups.map(group => [group.label, group.tools.map(tool => tool.id)])).toEqual([
      ['Google Drive', ['google_drive_search']],
    ]);
  });

  it('moves custom tools a connection owns into its group, after custom tools it owns none of', () => {
    const groups = catalogGroups(
      [
        { id: 'deploy_preview', label: 'deploy_preview', description: null, group: 'custom' },
        { id: 'jira_create_issue', label: 'jira_create_issue', description: null, group: 'custom' },
        { id: 'jira_search', label: 'jira_search', description: null, group: 'custom' },
        { id: 'linear_create_issue', label: 'linear_create_issue', description: null, group: 'connect' },
      ],
      {
        connections: [
          { integrationId: 'jira', name: 'Jira' },
          { integrationId: 'linear', name: 'Linear' },
        ],
      },
    );
    expect(groups.map(group => [group.key, group.label, group.tools.map(tool => tool.id)])).toEqual([
      ['custom', 'Custom tools', ['deploy_preview']],
      ['connect:jira', 'Jira', ['jira_create_issue', 'jira_search']],
      ['connect:linear', 'Linear', ['linear_create_issue']],
    ]);
  });

  it('drops the custom tools group when connections own all of them', () => {
    const groups = catalogGroups([{ id: 'jira_search', label: 'jira_search', description: null, group: 'custom' }], {
      connections: [{ integrationId: 'jira', name: 'Jira' }],
    });
    expect(groups.map(group => group.label)).toEqual(['Jira']);
  });

  it("doesn't call a granted tool unavailable when some tools failed to load", () => {
    const groups = catalogGroups(catalog, { granted: ['removed_tool'], partial: true });
    expect(groups.at(-1)).toMatchObject({ key: 'unchecked', label: 'Not checked' });
    expect(groups.at(-1)?.tools[0]).toMatchObject({ id: 'removed_tool', unchecked: true });
    expect(groups.at(-1)?.tools[0]?.unavailable).toBeUndefined();
  });
});

describe('group selection', () => {
  const sourceControl = catalogGroups(catalog).find(group => group.key === 'source_control');
  if (!sourceControl) throw new Error('The catalog has no source control group.');

  it('counts picked tools and is checked, indeterminate or clear', () => {
    expect(groupSelection(sourceControl, [])).toEqual({ count: 0, checked: false });
    expect(groupSelection(sourceControl, ['source_control_review_change_request', 'deploy_preview'])).toEqual({
      count: 1,
      checked: 'indeterminate',
    });
    expect(
      groupSelection(sourceControl, ['source_control_create_change_request', 'source_control_review_change_request']),
    ).toEqual({ count: 2, checked: true });
  });

  it('picks every tool of a partly picked group, and clears a fully picked one, keeping other groups', () => {
    const partly = ['deploy_preview', 'source_control_review_change_request'];
    const all = toggleGroup(sourceControl, partly);
    expect(all).toEqual([
      'deploy_preview',
      'source_control_review_change_request',
      'source_control_create_change_request',
    ]);
    expect(toggleGroup(sourceControl, all)).toEqual(['deploy_preview']);
  });
});

describe('grantSummary', () => {
  const boards = [
    {
      name: 'Work',
      phases: [
        { name: 'Build' },
        { name: 'Self-review', tools: ['deploy_preview'] },
        { name: 'PR review', tools: ['deploy_preview'] },
      ],
    },
    { name: 'Bugs', phases: [{ name: 'Fix', tools: null }] },
  ];

  it('names the boards and phases that grant a tool, and says others leave it to every phase', () => {
    expect(grantSummary('deploy_preview', boards)).toBe(
      'Only in Work › Self-review, PR review. Every phase on other boards.',
    );
    expect(grantSummary('deploy_preview', boards.slice(0, 1))).toBe('Only in Work › Self-review, PR review');
    expect(grantSummary('slack_post', boards)).toBe('Every phase');
  });

  it('names a phase ending with the tool, which calls it whatever the grants say', () => {
    const work = [
      {
        name: 'Work',
        phases: [
          { name: 'Build', tools: ['source_control_create_change_request'] },
          { name: 'Self-review', exitTool: { id: 'source_control_create_change_request' } },
        ],
      },
    ];
    expect(grantSummary('source_control_create_change_request', work)).toBe('Only in Work › Build, Self-review');
    // A phase ending with a tool no phase grants changes nothing: every phase may call it.
    expect(
      grantSummary('deploy_preview', [{ name: 'Work', phases: [{ name: 'QA', exitTool: { id: 'deploy_preview' } }] }]),
    ).toBe('Every phase');
  });
});

function Picker({ initial }: { initial: string[] }) {
  const [selected, setSelected] = useState(initial);
  return (
    <ToolCatalogPicker
      groups={catalogGroups(catalog, { granted: selected })}
      selection={{ selected, onChange: setSelected, label: 'QA' }}
    />
  );
}

describe('ToolCatalogPicker', () => {
  it('shows "N of M" per group and a mixed group checkbox for a partly picked group', () => {
    render(<Picker initial={['source_control_review_change_request']} />);
    expect(screen.getByRole('button', { name: 'Source control: 1 of 2' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Factory: 0 of 1' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'QA: all source control tools' }).getAttribute('aria-checked')).toBe(
      'mixed',
    );
  });

  it('picks the whole group from its checkbox, then each tool from its switch', () => {
    render(<Picker initial={[]} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'QA: all source control tools' }));
    expect(screen.getByRole('button', { name: 'Source control: 2 of 2' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Source control: 2 of 2' }));
    fireEvent.click(screen.getByRole('switch', { name: 'QA: opens change requests' }));
    expect(screen.getByRole('button', { name: 'Source control: 1 of 2' })).toBeTruthy();
  });

  it('keeps a granted tool no session gets so it can be turned off', () => {
    render(<Picker initial={['removed_tool']} />);
    // A group holding a granted tool starts open.
    expect(screen.getByRole('button', { name: 'Not available: 1 of 1' }).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('No session gets this tool now. Turn it off to stop granting it.')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'QA: removed_tool' }));
    expect(screen.queryByRole('button', { name: /Not available/ })).toBeNull();
  });
});
