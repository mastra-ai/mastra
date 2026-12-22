import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { listListContentTypesInputSchemaChecked } from '../providers/sharepoint-online/tools/list-list-content-types.js';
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

  it.each([
    'https://graph.microsoft.com.evil.com/x',
    'https://evil.com/v1.0/me',
    '//evil.com/v1.0/me',
    'https://graph.microsoft.com/v1.0/me/messages?x=1',
    'https://graph.microsoft.com/v1.0/sites/s/lists/../contentTypes?x=1',
    'https://graph.microsoft.com/v1.0/sites/%2e%2e/lists/l/contentTypes?x=1',
    'https://graph.microsoft.com/v1.0/sites/.%2E/lists/l/contentTypes?x=1',
    'https://graph.microsoft.com/v1.0/sites/s\\..\\../lists/l/contentTypes?x=1',
  ])('rejects a cursor for another host or endpoint (%s) without calling the proxy', async cursor => {
    const { tools, fetchMock } = makeTools();
    const result = await tools[toolId]!.execute!({ siteId: 's', listId: 'l', cursor }, {});
    expect(result).toMatchObject({ error: true, message: expect.stringContaining('must be the next_cursor') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("follows a next-page link that writes IDs as sites('id')", async () => {
    const { tools, fetchMock } = makeTools();
    const path = "/v1.0/sites('s')/lists('l')/contentTypes?$skiptoken=a";
    await tools[toolId]!.execute!({ siteId: 's', listId: 'l', cursor: `https://graph.microsoft.com${path}` }, {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(String(fetchMock.mock.calls[0]![0]))).toContain(path);
  });

  it('exposes the cursor pattern in the JSON schema the model sees', () => {
    const cursor = z.toJSONSchema(listListContentTypesInputSchemaChecked).properties?.cursor;
    expect(cursor).toMatchObject({
      pattern: expect.stringContaining('contentTypes'),
      description: expect.stringContaining('@odata.nextLink'),
    });
  });
});

describe('SharePoint site page cursors', () => {
  const pagesToolId = 'sharepoint_online_list_site_pages';

  it.each([
    '/v1.0/sites/contoso.sharepoint.com,1,2/pages/microsoft.graph.sitePage?$skiptoken=a',
    "/v1.0/sites('s')/pages/microsoft.graph.sitePage?$skiptoken=a",
    'https://graph.microsoft.com/v1.0/sites/s/pages/microsoft.graph.sitePage?$skiptoken=a',
  ])('follows a next-page cursor (%s)', async cursor => {
    const { tools, fetchMock } = makeTools();
    await tools[pagesToolId]!.execute!({ siteId: 's', cursor }, {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(String(fetchMock.mock.calls[0]![0]))).toBe(
      `https://example.test/v2/connections/conn-1/proxy${cursor.replace('https://graph.microsoft.com', '')}`,
    );
  });

  it.each([
    'https://graph.microsoft.com.evil.com/v1.0/sites/s/pages/microsoft.graph.sitePage?x=1',
    '.evil.com/v1.0/sites/s/pages/microsoft.graph.sitePage?x=1',
    '//evil.com/v1.0/sites/s/pages/microsoft.graph.sitePage?x=1',
    '/v1.0/me/messages?x=1',
    '/v1.0/sites/../pages/microsoft.graph.sitePage?x=1',
    '/v1.0/sites/%2e%2e/pages/microsoft.graph.sitePage?x=1',
  ])('rejects a cursor for another host or endpoint (%s) without calling the proxy', async cursor => {
    const { tools, fetchMock } = makeTools();
    const result = await tools[pagesToolId]!.execute!({ siteId: 's', cursor }, {});
    expect(result).toMatchObject({ error: true, message: expect.stringContaining('must be the nextCursor') });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
