// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { GatewayCreditsNotice, GatewayCreditsProvider, GatewayCreditsRunError } from '../gateway-credits';
import { ASK_ADMIN_FOR_CREDITS } from '../gateway-credits-context';
import type { GatewayCredits } from '../gateway-credits-context';
import { gatewayCreditsPickerNotice } from '../gateway-credits-picker-notice';

const ADD_CREDITS_URL = 'https://projects.mastra.ai/add-credits/org_1';
const empty: GatewayCredits = { outOfCredits: true, remaining: 0, addCreditsUrl: ADD_CREDITS_URL };

afterEach(cleanup);

describe('gatewayCreditsPickerNotice', () => {
  it('warns while the gateway is out of credits, linking to add more', () => {
    const notice = gatewayCreditsPickerNotice(empty);
    render(
      <>
        {notice?.message}
        {notice?.action}
      </>,
    );
    expect(screen.getByText('No Gateway credits left')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Add credits' }).getAttribute('href')).toBe(ADD_CREDITS_URL);
  });

  it('says nothing at $0 when the gateway lets own provider keys (BYOK) serve requests', () => {
    expect(gatewayCreditsPickerNotice({ outOfCredits: false, remaining: 0, addCreditsUrl: ADD_CREDITS_URL })).toBe(
      undefined,
    );
  });

  it('says nothing before the host has read the credits', () => {
    expect(gatewayCreditsPickerNotice(undefined)).toBe(undefined);
  });

  it('points a viewer who cannot buy credits to an admin', () => {
    const notice = gatewayCreditsPickerNotice({ ...empty, canAddCredits: false });
    expect(notice?.action).toBe(ASK_ADMIN_FOR_CREDITS);
  });
});

describe('GatewayCreditsNotice', () => {
  it('renders nothing while credits are left', () => {
    const { container } = render(<GatewayCreditsNotice credits={{ ...empty, outOfCredits: false, remaining: 4 }} />);
    expect(container.textContent).toBe('');
  });

  it('asks an admin instead of linking when the viewer cannot buy credits', () => {
    render(<GatewayCreditsNotice credits={{ ...empty, canAddCredits: false }} />);
    expect(screen.getByText(ASK_ADMIN_FOR_CREDITS)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Add credits' })).toBe(null);
  });
});

describe('GatewayCreditsRunError', () => {
  it("offers the host's add-credits link beside the error", () => {
    render(
      <GatewayCreditsProvider credits={empty}>
        <GatewayCreditsRunError />
      </GatewayCreditsProvider>,
    );
    expect(screen.getByText('Out of Mastra Gateway credits')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Add credits' }).getAttribute('href')).toBe(ADD_CREDITS_URL);
  });

  it('explains the error without an action when the host has no credits to offer', () => {
    render(<GatewayCreditsRunError />);
    expect(screen.getByText('Out of Mastra Gateway credits')).toBeTruthy();
    expect(screen.queryByRole('link')).toBe(null);
  });
});
