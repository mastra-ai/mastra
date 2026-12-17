import { describe, expect, it } from 'vitest';

import { toolSourceFromCatalog } from './useToolCatalog';

describe('toolSourceFromCatalog', () => {
  it('names a tool by the integration the catalog says provides it, matching exact tool ids', () => {
    const source = toolSourceFromCatalog([
      { id: 'slack_send_message', integrationName: 'Slack' },
      { id: 'slack_send_message_extra' },
      { id: 'view' },
    ]);

    expect(source?.('slack_send_message')).toBe('Slack');
    expect(source?.('slack_send_message_extra')).toBeUndefined();
    expect(source?.('slack')).toBeUndefined();
    expect(source?.('view')).toBeUndefined();
  });

  it('stays undefined until the catalog knows an integration', () => {
    expect(toolSourceFromCatalog(undefined)).toBeUndefined();
    expect(toolSourceFromCatalog([])).toBeUndefined();
    expect(toolSourceFromCatalog([{ id: 'view' }])).toBeUndefined();
  });
});
