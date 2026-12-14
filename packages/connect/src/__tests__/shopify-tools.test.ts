import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { RequestContext } from '@mastra/core/request-context';
import { isValidationError } from '@mastra/core/tools';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { tools } from '../tools.js';

// The Shopify tools run through the public `tools()` resolver against a real
// HTTP server standing in for the Mastra platform, so each test sees the exact
// GraphQL document and variables that would reach Shopify through the proxy.

const connection = {
  id: 'shp_test',
  integrationId: 'shopify',
  status: 'active',
  connectedByUserId: 'user_1',
  connectedAt: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  accountLabel: 'acme-store',
  displayName: null,
  resourceId: null,
};

const integration = {
  id: 'shopify',
  provider: 'shopify',
  displayName: 'Shopify',
  logoUrl: '',
  authType: 'OAUTH2',
  authFields: [],
  capabilities: { proxy: true, webhooks: false, mcp: false },
  surfaces: ['tools'],
  comingSoon: false,
  minConnectVersion: null,
};

const PROXY_PREFIX = `/v2/connections/${connection.id}/proxy`;

interface RecordedRequest {
  method: string | undefined;
  target: string;
  body?: { query?: string; variables?: Record<string, unknown> };
}

const PRODUCT_GID = 'gid://shopify/Product/801';

const createdProduct = {
  id: PRODUCT_GID,
  title: 'Smoke Mug',
  handle: 'smoke-mug',
  descriptionHtml: '<p>A mug.</p>',
  productType: 'Drinkware',
  vendor: 'Acme',
  status: 'DRAFT',
  tags: ['smoke'],
  seo: { title: 'Smoke Mug', description: null },
};

describe('Shopify tools', () => {
  let server: Server;
  let baseUrl: string;
  let requests: RecordedRequest[];
  let answer: (target: string, body: RecordedRequest['body']) => { status: number; body: unknown };
  let resolutions = 0;

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      const target = request.url ?? '/';
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(body === undefined ? '' : JSON.stringify(body));
      };
      if (target.endsWith('/connections')) return send(200, { connections: [connection] });
      if (target.endsWith('/integrations')) return send(200, { integrations: [integration] });
      if (!target.startsWith(PROXY_PREFIX)) return send(404, { error: `unexpected request ${target}` });
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const recorded: RecordedRequest = {
        method: request.method,
        target: target.slice(PROXY_PREFIX.length),
        ...(raw && { body: JSON.parse(raw) }),
      };
      requests.push(recorded);
      const { status, body } = answer(recorded.target, recorded.body);
      send(status, body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.close();
    await once(server, 'close');
  });

  beforeEach(() => {
    requests = [];
    answer = () => ({ status: 204, body: undefined });
  });

  async function run(toolId: string, input: Record<string, unknown>) {
    const resolved = await tools({
      providers: { shopify: { connectionId: connection.id } },
      allowTools: [toolId],
      projectId: `proj_${++resolutions}`,
      client: { accessToken: 'test-platform-token', baseUrl },
    })();
    const tool = resolved[toolId] as
      { execute?: (input: unknown, context: { requestContext: RequestContext }) => Promise<unknown> } | undefined;
    if (!tool?.execute) throw new Error(`${toolId} was not resolved`);
    const result = await tool.execute(input, { requestContext: new RequestContext() });
    if (isValidationError(result)) throw new Error(`${toolId} failed validation: ${result.message}`);
    return result;
  }

  async function expectRefused(toolId: string, input: Record<string, unknown>) {
    await expect(run(toolId, input)).rejects.toThrow(/failed validation/);
    expect(requests).toEqual([]);
  }

  describe('product lifecycle wire format', () => {
    it.each([false, true])(
      'requires a provider success record before claiming variant deletion (present: %s)',
      async present => {
        const variantId = 'gid://shopify/ProductVariant/802';
        answer = () => ({
          status: 200,
          body: {
            data: {
              productVariantsBulkDelete: {
                product: present ? { id: PRODUCT_GID, title: 'Smoke Mug' } : null,
                userErrors: [],
              },
            },
          },
        });

        const result = run('shopify_delete_product_variants', { product_id: PRODUCT_GID, variant_ids: [variantId] });
        if (present) {
          await expect(result).resolves.toMatchObject({ product_id: PRODUCT_GID, deleted_variant_ids: [variantId] });
        } else {
          await expect(result).rejects.toThrow(/did not confirm variant deletion/);
        }
        expect(requests[0]?.body?.variables).toEqual({ productId: PRODUCT_GID, variantsIds: [variantId] });
      },
    );

    it('creates a product and maps the productCreate payload', async () => {
      answer = () => ({
        status: 200,
        body: { data: { productCreate: { product: createdProduct, userErrors: [] } } },
      });

      const result = await run('shopify_create_product', {
        title: 'Smoke Mug',
        status: 'DRAFT',
        productType: 'Drinkware',
        tags: ['smoke'],
      });

      expect(requests).toHaveLength(1);
      const request = requests[0]!;
      expect(request.method).toBe('POST');
      expect(request.target).toContain('/graphql.json');
      expect(request.body?.query).toContain('productCreate');
      // Everything crosses the wire as GraphQL variables, never spliced into the document.
      expect(request.body?.variables).toEqual({
        product: { title: 'Smoke Mug', status: 'DRAFT', productType: 'Drinkware', tags: ['smoke'] },
      });

      expect(result).toMatchObject({
        id: PRODUCT_GID,
        title: 'Smoke Mug',
        handle: 'smoke-mug',
        status: 'DRAFT',
        tags: ['smoke'],
      });
    });

    it('reads a product back and flattens variant and media edges', async () => {
      answer = () => ({
        status: 200,
        body: {
          data: {
            product: {
              id: PRODUCT_GID,
              title: 'Smoke Mug',
              description: 'A mug.',
              handle: 'smoke-mug',
              productType: 'Drinkware',
              vendor: 'Acme',
              status: 'DRAFT',
              totalInventory: 3,
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-02T00:00:00Z',
              variants: {
                edges: [
                  {
                    node: {
                      id: 'gid://shopify/ProductVariant/9001',
                      title: 'Default Title',
                      sku: 'MUG-1',
                      price: '12.00',
                      barcode: null,
                      inventoryQuantity: 3,
                    },
                  },
                ],
              },
              media: {
                edges: [
                  {
                    node: {
                      id: 'gid://shopify/MediaImage/31',
                      alt: 'mug',
                      image: { url: 'https://cdn.shopify.com/mug.png' },
                    },
                  },
                ],
              },
            },
          },
        },
      });

      const result = await run('shopify_get_product', { id: PRODUCT_GID });

      expect(requests[0]?.body?.variables).toEqual({ id: PRODUCT_GID });
      expect(result).toMatchObject({
        id: PRODUCT_GID,
        title: 'Smoke Mug',
        totalInventory: 3,
        variants: [
          {
            id: 'gid://shopify/ProductVariant/9001',
            title: 'Default Title',
            sku: 'MUG-1',
            price: '12.00',
            inventoryQuantity: 3,
          },
        ],
        media: [{ id: 'gid://shopify/MediaImage/31', alt: 'mug', url: 'https://cdn.shopify.com/mug.png' }],
      });
    });

    it('updates only the provided fields', async () => {
      answer = () => ({
        status: 200,
        body: {
          data: { productUpdate: { product: { id: PRODUCT_GID, title: 'Smoke Mug v2' }, userErrors: [] } },
        },
      });

      await run('shopify_update_product', { id: PRODUCT_GID, title: 'Smoke Mug v2' });

      expect(requests[0]?.body?.variables).toEqual({ product: { id: PRODUCT_GID, title: 'Smoke Mug v2' } });
    });

    it('deletes a product and returns the deleted id', async () => {
      answer = () => ({
        status: 200,
        body: { data: { productDelete: { deletedProductId: PRODUCT_GID, userErrors: [] } } },
      });

      const result = await run('shopify_delete_product', { productId: PRODUCT_GID });

      expect(requests[0]?.body?.variables).toEqual({ input: { id: PRODUCT_GID } });
      expect(result).toMatchObject({ deletedProductId: PRODUCT_GID, userErrors: [] });
    });
  });

  describe('pagination', () => {
    const productsPage = (hasNextPage: boolean) => ({
      data: {
        products: {
          nodes: [
            {
              id: PRODUCT_GID,
              title: 'Smoke Mug',
              handle: 'smoke-mug',
              description: null,
              vendor: 'Acme',
              productType: 'Drinkware',
              status: 'DRAFT',
              tags: ['smoke'],
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-02T00:00:00Z',
              publishedAt: null,
            },
          ],
          pageInfo: { hasNextPage, endCursor: 'cursor-2' },
        },
      },
    });

    it('passes the after cursor through and maps pageInfo to nextCursor', async () => {
      answer = () => ({ status: 200, body: productsPage(true) });

      const result = (await run('shopify_list_products', { first: 1, after: 'cursor-1' })) as {
        products: unknown[];
        nextCursor?: string;
      };

      expect(requests[0]?.body?.variables).toMatchObject({ first: 1, after: 'cursor-1' });
      expect(result.products).toHaveLength(1);
      expect(result.nextCursor).toBe('cursor-2');
    });

    it('omits nextCursor on the last page', async () => {
      answer = () => ({ status: 200, body: productsPage(false) });

      const result = (await run('shopify_list_products', { first: 1 })) as { nextCursor?: string };

      expect(result.nextCursor).toBeUndefined();
    });
  });

  describe('vendor failure propagation', () => {
    it('surfaces top-level GraphQL errors', async () => {
      answer = () => ({
        status: 200,
        body: { errors: [{ message: 'Throttled' }] },
      });

      await expect(run('shopify_create_product', { title: 'Smoke Mug' })).rejects.toThrow(/Throttled/);
    });

    it('surfaces mutation userErrors', async () => {
      answer = () => ({
        status: 200,
        body: {
          data: {
            productCreate: {
              product: null,
              userErrors: [{ field: ['product', 'title'], message: 'Title has already been taken' }],
            },
          },
        },
      });

      await expect(run('shopify_create_product', { title: 'Smoke Mug' })).rejects.toThrow(
        /Title has already been taken/,
      );
    });

    it('rejects responses that do not match the published schema', async () => {
      answer = () => ({ status: 200, body: { data: { product: { nope: true } } } });

      await expect(run('shopify_get_product', { id: PRODUCT_GID })).rejects.toThrow(/Unexpected response format/);
    });

    it('does not replay a GraphQL mutation after a transient 5xx', async () => {
      answer = () => ({ status: 502, body: { error: 'bad gateway' } });

      await expect(run('shopify_create_product', { title: 'Smoke Mug' })).rejects.toThrow();

      // GraphQL mutations go over plain POST with no Idempotency-Key header,
      // so the proxy must give them exactly one attempt.
      expect(requests).toHaveLength(1);
    });

    // Regression for the generator's dropAxiosStatusText adaptation: the
    // upstream list-customer-segments template reads `response.statusText`,
    // which the platform proxy response does not carry. The adapted module
    // must still report the empty reply (and keep working on real payloads).
    it('reports an empty reply from list_customer_segments without axios statusText', async () => {
      answer = () => ({ status: 200, body: null });

      await expect(run('shopify_list_customer_segments', {})).rejects.toThrow(/empty response/i);
    });

    it('maps customer segments and pageInfo after the statusText adaptation', async () => {
      answer = () => ({
        status: 200,
        body: {
          data: {
            segments: {
              edges: [
                { node: { id: 'gid://shopify/Segment/1', name: 'VIPs', query: 'amount_spent > 100' }, cursor: 'c1' },
              ],
              pageInfo: { hasNextPage: true },
            },
          },
        },
      });

      const result = await run('shopify_list_customer_segments', {});

      expect(result).toEqual({
        segments: [{ id: 'gid://shopify/Segment/1', name: 'VIPs', query: 'amount_spent > 100' }],
        next_cursor: 'c1',
      });
    });
  });

  describe('refund idempotency key hardening', () => {
    const refundResponse = {
      status: 200,
      body: {
        data: {
          refundCreate: {
            refund: { id: 'gid://shopify/Refund/55', createdAt: '2026-01-03T00:00:00Z' },
            userErrors: [],
          },
        },
      },
    };

    it.each([
      ['a quote breaking out of the directive', 'abc") { x } mutation Evil { shopResourceFeedbackCreate'],
      ['a backslash escape', 'abc\\'],
      ['a newline', 'abc\ndef'],
      ['an overlong key', 'a'.repeat(65)],
      ['an empty key', ''],
    ])('refuses %s before any HTTP request', async (_label, idempotencyKey) => {
      await expectRefused('shopify_create_refund', { orderId: 'gid://shopify/Order/7', idempotencyKey });
    });

    it('sends a caller-provided key inside the @idempotent directive', async () => {
      answer = () => refundResponse;

      const result = await run('shopify_create_refund', {
        orderId: 'gid://shopify/Order/7',
        idempotencyKey: 'run-k7fx3_refund-1',
      });

      expect(requests[0]?.body?.query).toContain('@idempotent(key: "run-k7fx3_refund-1")');
      expect(requests[0]?.body?.variables).toEqual({ input: { orderId: 'gid://shopify/Order/7' } });
      expect(result).toMatchObject({ refund: { id: 'gid://shopify/Refund/55' } });
    });

    it('generates a UUID key when none is provided', async () => {
      answer = () => refundResponse;

      await run('shopify_create_refund', { orderId: 'gid://shopify/Order/7' });

      expect(requests[0]?.body?.query).toMatch(
        /@idempotent\(key: "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"\)/,
      );
    });

    it('exposes the key constraint in the published input schema', async () => {
      const { createRefundInputSchemaChecked } = await import('../providers/shopify/tools/create-refund.js');
      const good = createRefundInputSchemaChecked.safeParse({
        orderId: 'gid://shopify/Order/7',
        idempotencyKey: 'Abc-123_x',
      });
      const bad = createRefundInputSchemaChecked.safeParse({
        orderId: 'gid://shopify/Order/7',
        idempotencyKey: 'abc"def',
      });
      expect(good.success).toBe(true);
      expect(bad.success).toBe(false);
    });
  });
});
