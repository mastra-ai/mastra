import { describe, expect, it, vi } from 'vitest';

import { workosSdkMock } from './_types/workos-sdk-mock';
import { MastraRBACWorkos } from './rbac-provider';

vi.mock('@workos-inc/node');

describe('MastraRBACWorkos', () => {
  it('should forward WorkOS client options', () => {
    new MastraRBACWorkos({
      apiKey: 'sk_test_123',
      clientId: 'client_test_123',
      clientOptions: {
        timeout: 5_000,
        maxRetries: 0,
      },
      roleMapping: {
        _default: [],
      },
    });

    expect(workosSdkMock.construct).toHaveBeenLastCalledWith('sk_test_123', {
      timeout: 5_000,
      maxRetries: 0,
      clientId: 'client_test_123',
    });
  });
});
