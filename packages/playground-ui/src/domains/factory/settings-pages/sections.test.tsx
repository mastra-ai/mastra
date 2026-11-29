// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BehaviorSection } from './behavior-section';
import type { FactorySettingsHost } from './factory-settings-host';
import { FactorySettingsHostContext } from './factory-settings-host';
import { ModelsSection } from './models-section';
import { PreferencesSection } from './preferences-section';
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
          routing: {
            scope: 'factory',
            loading: false,
            personal: { packs: <p>personal packs</p>, providers: null },
            factory: { packs: <p>factory packs</p>, providers: null },
          },
          voice: <p>voice input</p>,
        },
      },
      <ModelsSection />,
    );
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
