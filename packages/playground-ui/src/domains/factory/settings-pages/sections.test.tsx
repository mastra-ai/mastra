// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BehaviorSection } from './behavior-section';
import type { FactorySettingsHost } from './factory-settings-host';
import { FactorySettingsHostContext } from './factory-settings-host';
import { IntakeSection } from './intake-section';
import { ManageFactorySection } from './manage-factory-section';
import { ModelsSection } from './models-section';
import { PreferencesSection } from './preferences-section';
import { RepositoriesSection } from './repositories-section';
import { SkillsSection } from './skills-section';
import { ToolsSection } from './tools-section';

afterEach(cleanup);

function withHost(host: FactorySettingsHost, children: ReactNode) {
  return render(<FactorySettingsHostContext.Provider value={host}>{children}</FactorySettingsHostContext.Provider>);
}

describe('ModelsSection', () => {
  it('renders the host routing and voice slot', () => {
    withHost(
      {
        models: {
          routing: <p>model routing</p>,
          voice: <p>voice input</p>,
        },
      },
      <ModelsSection />,
    );
    expect(screen.getByText('model routing')).toBeTruthy();
    expect(screen.getByText('voice input')).toBeTruthy();
  });

  it('fails loudly when the host omits the section', () => {
    expect(() => withHost({}, <ModelsSection />)).toThrow(/does not supply "models"/);
  });
});

describe('PreferencesSection', () => {
  it('renders without host data', () => {
    withHost({}, <PreferencesSection />);
    expect(screen.getAllByRole('heading').length).toBeGreaterThan(0);
  });
});

describe('ToolsSection', () => {
  it('shows the scope the host gives its tools', () => {
    withHost(
      {
        tools: {
          title: 'Tools',
          description: 'Tools',
          connections: { status: 'success', connections: [] },
          toolList: { status: 'success', tools: [], otherLabel: 'Other' },
          manageHref: '/connect',
          scope: 'factory',
        },
      },
      <ToolsSection />,
    );
    expect(screen.getByText('Factory-wide')).toBeTruthy();
  });

  it('groups host tools under their connection and links to manage them', () => {
    render(
      <FactorySettingsHostContext.Provider
        value={{
          tools: {
            title: 'Connect tools',
            description: 'Tools from connections.',
            connections: {
              status: 'success',
              connections: [
                {
                  id: 'c1',
                  integrationId: 'linear',
                  providerName: 'Linear',
                  logoUrl: null,
                  accountLabel: null,
                  status: 'active',
                },
              ],
            },
            toolList: {
              status: 'success',
              tools: [{ name: 'linear_create_issue', description: null, requiresApproval: false }],
              otherLabel: 'Other tools',
              onRetry: () => {},
            },
            manageHref: 'https://example.com/connect',
          },
        }}
      >
        <ToolsSection />
      </FactorySettingsHostContext.Provider>,
    );
    expect(screen.getByText('Connect tools')).toBeTruthy();
    expect(screen.getByText('Linear')).toBeTruthy();
  });

  it('turns a connection on through the host selection and shows a failed save', () => {
    const onToggle = vi.fn();
    withHost(
      {
        tools: {
          title: 'Tools',
          description: 'Tools',
          connections: {
            status: 'success',
            connections: [
              {
                id: 'c1',
                integrationId: 'linear',
                providerName: 'Linear',
                logoUrl: null,
                accountLabel: null,
                status: 'active',
              },
            ],
          },
          toolList: { status: 'success', tools: [], otherLabel: 'Other', onRetry: () => {} },
          manageHref: '/connect',
          selection: { enabledIds: [], onToggle, errorMessage: 'Only admins can change Factory tools' },
        },
      },
      <ToolsSection />,
    );
    const toggle = screen.getByRole('switch', { name: 'Select Linear' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledWith('c1', true);
    expect(screen.getByText('Only admins can change Factory tools')).toBeTruthy();
  });

  it('names same-provider switches apart and toggles the one picked', () => {
    const onToggle = vi.fn();
    const linear = (id: string) => ({
      id,
      integrationId: 'linear',
      providerName: 'Linear',
      logoUrl: null,
      accountLabel: null,
      status: 'active' as const,
    });
    withHost(
      {
        tools: {
          title: 'Tools',
          description: 'Tools',
          connections: { status: 'success', connections: [linear('c1'), linear('c2')] },
          toolList: { status: 'success', tools: [], otherLabel: 'Other', onRetry: () => {} },
          manageHref: '/connect',
          selection: { enabledIds: [], onToggle },
        },
      },
      <ToolsSection />,
    );
    fireEvent.click(screen.getByRole('switch', { name: 'Select Linear – c2' }));
    expect(onToggle).toHaveBeenCalledWith('c2', true);
    expect(screen.getByRole('switch', { name: 'Select Linear – c1' })).toBeTruthy();
  });
});

describe('BehaviorSection', () => {
  it('changes a tool permission through the host', () => {
    const setPermissionForCategory = vi.fn(() => Promise.resolve());
    render(
      <FactorySettingsHostContext.Provider
        value={{
          behavior: {
            settings: null,
            onBehaviorChange: () => Promise.resolve(),
            permissions: { categories: { execute: 'ask' }, tools: {} },
            setPermissionForCategory,
          },
        }}
      >
        <BehaviorSection />
      </FactorySettingsHostContext.Provider>,
    );
    const execute = screen.getByRole('radiogroup', { name: 'Execute permission' });
    fireEvent.click(within(execute).getByRole('radio', { name: 'Deny' }));
    expect(setPermissionForCategory).toHaveBeenCalledWith('execute', 'deny');
  });
});

describe('SkillsSection', () => {
  it('links each skill and the phases that run it, and offers a new skill when the host allows it', () => {
    render(
      <FactorySettingsHostContext.Provider
        value={{
          skills: {
            skills: {
              status: 'success',
              skills: [
                {
                  skill: { name: 'triage', description: 'Sort issues', content: '' },
                  href: '/skills/triage',
                  uses: [{ key: 'b/p', board: 'Work', phase: 'Build', href: '/boards/b/p' }],
                },
              ],
            },
            newSkillHref: '/skills/new',
            LinkComponent: 'a',
          },
        }}
      >
        <SkillsSection />
      </FactorySettingsHostContext.Provider>,
    );
    expect(screen.getByRole('link', { name: 'triage' }).getAttribute('href')).toBe('/skills/triage');
    expect(screen.getByRole('link', { name: 'Work › Build' }).getAttribute('href')).toBe('/boards/b/p');
    expect(screen.getByText('New skill')).toBeTruthy();
  });

  it('wraps a long list of phases under the skill instead of in its right slot, keeping the description truncated', () => {
    const description = 'Re-reviews a pull request after new commits land. '.repeat(10);
    const boards = ['Open source', 'Platform', 'Mastra Website', 'Security', 'OSS Features', 'Renovate'];
    render(
      <FactorySettingsHostContext.Provider
        value={{
          skills: {
            skills: {
              status: 'success',
              skills: [
                {
                  skill: { name: 'factory-rereview', description, content: '' },
                  href: '/skills/factory-rereview',
                  uses: boards.map(board => ({
                    key: `${board}/review`,
                    board,
                    phase: 'PR review',
                    href: `/boards/${board}/review`,
                  })),
                },
              ],
            },
            LinkComponent: 'a',
          },
        }}
      >
        <SkillsSection />
      </FactorySettingsHostContext.Provider>,
    );
    for (const board of boards) {
      expect(screen.getByRole('link', { name: `${board} › PR review` }).getAttribute('href')).toBe(
        `/boards/${board}/review`,
      );
    }
    const uses = screen.getByText('Runs in').closest('[data-slot="skill-uses"]');
    if (!uses) throw new Error('expected the "Runs in" list');
    // `SettingsItem`'s right slot never shrinks, so a list inside it overflows the card instead of wrapping.
    expect(uses.closest('[data-slot="settings-item"]')).toBeNull();
    expect(uses.className).toContain('flex-wrap');
    const descriptionEl = screen.getByText(description.trim(), { normalizer: text => text.trim() });
    expect(descriptionEl.className).toContain('truncate');
    expect(descriptionEl.closest('[data-slot="settings-item"]')).not.toBeNull();
  });
});

describe('IntakeSection', () => {
  it('links to where the host manages source accounts', () => {
    withHost(
      {
        intake: {
          sources: { status: 'success', sources: [] },
          manage: { href: '/settings/connect', label: 'Mastra Connect' },
          LinkComponent: 'a',
        },
      },
      <IntakeSection />,
    );
    expect(screen.getByRole('link', { name: /Mastra Connect/ }).getAttribute('href')).toBe('/settings/connect');
  });

  it('renders the host source cards and links to the intake order', () => {
    render(
      <FactorySettingsHostContext.Provider
        value={{
          intake: {
            sources: {
              status: 'success',
              sources: [{ id: 'github', listing: 'connected', content: <p>GitHub card</p> }],
            },
            rulesHref: '/boards/work/rules',
            LinkComponent: 'a',
          },
        }}
      >
        <IntakeSection />
      </FactorySettingsHostContext.Provider>,
    );
    expect(screen.getByText('GitHub card')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'intake order' }).getAttribute('href')).toBe('/boards/work/rules');
  });

  it('retries through the host when sources fail to load', () => {
    const onRetry = vi.fn();
    render(
      <FactorySettingsHostContext.Provider
        value={{ intake: { sources: { status: 'error', onRetry }, LinkComponent: 'a' } }}
      >
        <IntakeSection />
      </FactorySettingsHostContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
  });
});

describe('RepositoriesSection', () => {
  it('renders the host list under its own title and links to setup', () => {
    render(
      <FactorySettingsHostContext.Provider
        value={{
          repositories: {
            title: 'Repositories',
            repositories: {
              status: 'success',
              ownerName: 'Coder',
              panel: <p>repo list</p>,
              setup: { href: '/agents/coder/edit', label: 'the agent' },
            },
            LinkComponent: 'a',
          },
        }}
      >
        <RepositoriesSection />
      </FactorySettingsHostContext.Provider>,
    );
    expect(screen.getByText('repo list')).toBeTruthy();
    expect(screen.getByText(/Repositories agents in Coder can edit/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'the agent' }).getAttribute('href')).toBe('/agents/coder/edit');
  });
});

describe('ManageFactorySection', () => {
  it('renders the host environment and hides delete and rename when unsupported', () => {
    render(
      <FactorySettingsHostContext.Provider
        value={{ manage: { factory: { status: 'success', name: 'Coder', environment: <p>sandbox setup</p> } } }}
      >
        <ManageFactorySection />
      </FactorySettingsHostContext.Provider>,
    );
    expect(screen.getByText('sandbox setup')).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Factory name' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete Coder' })).toBeNull();
  });

  it('renames the factory with trimmed input and disables save when unchanged or empty', async () => {
    const onRename = vi.fn().mockResolvedValue(undefined);
    render(
      <FactorySettingsHostContext.Provider
        value={{
          manage: {
            factory: {
              status: 'success',
              name: 'connect-fe',
              rename: { onRename, pending: false },
            },
          },
        }}
      >
        <ManageFactorySection />
      </FactorySettingsHostContext.Provider>,
    );

    const input = screen.getByRole('textbox', { name: 'Factory name' }) as HTMLInputElement;
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(input.value).toBe('connect-fe');
    expect(save.disabled).toBe(true);

    fireEvent.change(input, { target: { value: '   ' } });
    expect(save.disabled).toBe(true);

    fireEvent.change(input, { target: { value: '  Platform Engineering  ' } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(onRename).toHaveBeenCalledWith('Platform Engineering'));
  });

  it('displays rename error when provided by host and dismisses it on edit or Escape', () => {
    render(
      <FactorySettingsHostContext.Provider
        value={{
          manage: {
            factory: {
              status: 'success',
              name: 'connect-fe',
              rename: { onRename: vi.fn(), pending: false, error: 'Could not rename' },
            },
          },
        }}
      >
        <ManageFactorySection />
      </FactorySettingsHostContext.Provider>,
    );
    expect(screen.getByText('Could not rename')).toBeTruthy();

    const input = screen.getByRole('textbox', { name: 'Factory name' }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'New Name' } });
    expect(screen.queryByText('Could not rename')).toBeNull();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('connect-fe');
    expect(screen.queryByText('Could not rename')).toBeNull();
  });
});
