import { Rpc } from '@opencode/plugin/rpc';

/**
 * RPC contract between the server part and the TUI part. A stub until WP6 adds the methods and
 * events. This module must stay free of OpenTUI and `node:*` imports because both parts load it.
 */
export const MastraOm = Rpc.define({
  id: 'mastra-om',
  methods: {},
  events: {},
});
