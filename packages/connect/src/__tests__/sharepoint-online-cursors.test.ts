import { describe, expect, it, vi } from 'vitest';

import { createSharepointOnlineTools } from '../providers/sharepoint-online/tools.js';

const toolId = 'sharepoint_online_list_list_content_types';

function makeTools() {
  const fetchMock = vi.fn().mockImplementation(async () => Response.json({ value: [] }));
  const tools = createSharepointOnlineTools({
    connectionId: 'conn-1',
    client: { accessToken: 'token', baseUrl: 'https://example.test', fetch: fetchMock as unknown as typeof fetch },
  });
  return { tools, fetchMock };
}

describe('SharePoint list content type cursors', () => {
  it('follows a Microsoft Graph next-page link', async () => {
    const { tools, fetchMock } = makeTools();
    await tools[toolId]!.execute!(
      {
        siteId: 's',
        listId: 'l',
        cursor: 'https://graph.microsoft.com/v1.0/sites/s/lists/l/contentTypes?$skiptoken=a',
      },
      {},
    );
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://example.test/v2/connections/conn-1/proxy/v1.0/sites/s/lists/l/contentTypes?$skiptoken=a',
    );
  });

  it.each(['https://graph.microsoft.com.evil.com/x', 'https://evil.com/v1.0/me', '//evil.com/v1.0/me'])(
    'rejects a cursor on another host (%s) without calling the proxy',
    async cursor => {
      const { tools, fetchMock } = makeTools();
      await expect(tools[toolId]!.execute!({ siteId: 's', listId: 'l', cursor }, {})).rejects.toThrow(
        'Microsoft Graph URL',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});
