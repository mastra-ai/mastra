import { createVaultBindingTests } from './index';

createVaultBindingTests({
  name: 'Static credentials',
  setup: () => {
    const secret = crypto.randomUUID();
    const host = 'accounts.test';
    return {
      host,
      secret,
      grant: { label: 'Accounts', hosts: [host], credential: { type: 'static', secret, prefix: 'Bearer ' } },
    };
  },
});
