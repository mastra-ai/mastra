import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { runSmokeTests } from '../../scripts/smoke-test/runner.js';

// The Shopify smoke scenario runs against a real HTTP server standing in for
// the Mastra platform. Shopify's discount activation mutations reset startsAt
// to NOW (making a run-created discount live on the store), and publishing
// even a DRAFT product changes what a sales channel sees — so these tests
// check that the scenario only touches real records behind the explicit
// MASTRA_SMOKE_SHOPIFY_ALLOW_* opt-ins and probes synthetic ids otherwise.

const connection = {
  id: 'shopify_test',
  integrationId: 'shopify',
  status: 'active',
  connectedByUserId: 'user_1',
  connectedAt: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  accountLabel: 'smoke-store',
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

// Ids the stub store hands out. They use low numbers so they can never be
// confused with the scenario's synthetic probe gids (13-digit, 9xx…).
const PRODUCT_GID = 'gid://shopify/Product/101';
const PUBLICATION_GID = 'gid://shopify/Publication/11';
const LOCATION_GID = 'gid://shopify/Location/21';
const DISCOUNT_GIDS = {
  codeBasic: 'gid://shopify/DiscountCodeNode/201',
  codeBxgy: 'gid://shopify/DiscountCodeNode/202',
  codeFreeShipping: 'gid://shopify/DiscountCodeNode/203',
  autoBasic: 'gid://shopify/DiscountAutomaticNode/301',
  autoBxgy: 'gid://shopify/DiscountAutomaticNode/302',
  autoFreeShipping: 'gid://shopify/DiscountAutomaticNode/303',
};
const STORE_GIDS = new Set([PRODUCT_GID, PUBLICATION_GID, LOCATION_GID, ...Object.values(DISCOUNT_GIDS)]);
const WEBHOOK_GID = 'gid://shopify/WebhookSubscription/401';
const SYNTHETIC_GID = /^gid:\/\/shopify\/\w+\/9\d{12}$/;

interface GraphQLRequest {
  root: string;
  query: string;
  variables: Record<string, unknown>;
}

const product = {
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

/**
 * Answers just enough of Shopify's GraphQL Admin API for the shop reads,
 * product create, and discount lifecycles to get real (stub) ids; everything
 * else gets a plain 404, which the tools surface as `status=404` and the
 * scenario's probes accept as not-found.
 */
function answer(request: GraphQLRequest): { status: number; body?: unknown } {
  const { root, variables } = request;
  const data = (payload: unknown) => ({ status: 200, body: { data: { [root]: payload } } });
  switch (root) {
    case 'shop':
      return data({
        name: 'Smoke Store',
        email: 'owner@example.com',
        myshopifyDomain: 'smoke.myshopify.com',
        currencyCode: 'USD',
        plan: { displayName: 'Developer Preview', partnerDevelopment: true, shopifyPlus: false },
      });
    case 'locations':
      return data({
        nodes: [
          {
            id: LOCATION_GID,
            name: 'Warehouse',
            isActive: true,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
        pageInfo: { hasNextPage: false },
      });
    case 'location':
      return data({
        id: LOCATION_GID,
        name: 'Warehouse',
        isActive: true,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      });
    case 'publications':
      return data({
        nodes: [{ id: PUBLICATION_GID, name: 'Online Store', app: { id: 'gid://shopify/App/1' } }],
        pageInfo: { hasNextPage: false },
      });
    case 'productCreate':
      return data({ product, userErrors: [] });
    case 'productDelete':
      return data({ deletedProductId: PRODUCT_GID, userErrors: [] });
    case 'discountCodeBasicCreate':
      return data({ codeDiscountNode: { id: DISCOUNT_GIDS.codeBasic }, userErrors: [] });
    case 'discountCodeBxgyCreate':
      return data({ codeDiscountNode: { id: DISCOUNT_GIDS.codeBxgy }, userErrors: [] });
    case 'discountCodeFreeShippingCreate':
      return data({ codeDiscountNode: { id: DISCOUNT_GIDS.codeFreeShipping }, userErrors: [] });
    case 'discountAutomaticBasicCreate':
      return data({ automaticDiscountNode: { id: DISCOUNT_GIDS.autoBasic }, userErrors: [] });
    case 'discountAutomaticBxgyCreate':
      return data({ automaticDiscountNode: { id: DISCOUNT_GIDS.autoBxgy }, userErrors: [] });
    case 'discountAutomaticFreeShippingCreate':
      return data({ automaticDiscountNode: { id: DISCOUNT_GIDS.autoFreeShipping }, userErrors: [] });
    case 'discountCodeActivate':
      if (SYNTHETIC_GID.test(String(variables.id))) return { status: 404, body: { errors: 'Not Found' } };
      return data({ codeDiscountNode: { id: String(variables.id) }, userErrors: [] });
    case 'discountCodeDeactivate':
      return data({
        codeDiscountNode: { id: String(variables.id), codeDiscount: { status: 'EXPIRED' } },
        userErrors: [],
      });
    case 'discountAutomaticActivate':
      if (SYNTHETIC_GID.test(String(variables.id))) return { status: 404, body: { errors: 'Not Found' } };
      return data({
        automaticDiscountNode: { id: String(variables.id), automaticDiscount: { status: 'ACTIVE' } },
        userErrors: [],
      });
    case 'discountAutomaticDeactivate':
      return data({ automaticDiscountNode: { automaticDiscount: { status: 'EXPIRED' } }, userErrors: [] });
    case 'discountCodeDelete':
      return data({ deletedCodeDiscountId: String(variables.id), userErrors: [] });
    case 'discountAutomaticDelete':
      return data({ deletedAutomaticDiscountId: String(variables.id), userErrors: [] });
    case 'publishablePublish':
    case 'publishableUnpublish':
      if (SYNTHETIC_GID.test(String(variables.id))) return { status: 404, body: { errors: 'Not Found' } };
      return data({ publishable: { id: String(variables.id) }, userErrors: [] });
    default:
      return { status: 404, body: { errors: 'Not Found' } };
  }
}

/** Every absolute URL appearing anywhere in a value sent to the stub. */
function collectUrls(value: unknown): string[] {
  if (typeof value === 'string') return /^https?:\/\//.test(value) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(collectUrls);
  if (value && typeof value === 'object') return Object.values(value).flatMap(collectUrls);
  return [];
}

describe('Shopify smoke scenario', () => {
  let server: Server;
  let baseUrl: string;
  let requests: GraphQLRequest[];
  let overrides: Record<string, (request: GraphQLRequest) => { status: number; body?: unknown }>;
  let projects = 0;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const target = request.url ?? '/';
      let raw = '';
      request.on('data', chunk => (raw += chunk));
      request.on('end', () => {
        const send = (status: number, payload?: unknown) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(payload === undefined ? '' : JSON.stringify(payload));
        };
        if (target.endsWith('/connections')) return send(200, { connections: [connection] });
        if (target.endsWith('/integrations')) return send(200, { integrations: [integration] });
        if (!target.startsWith(PROXY_PREFIX)) return send(404, { error: `unexpected ${target}` });
        const body = raw ? (JSON.parse(raw) as { query?: string; variables?: Record<string, unknown> }) : {};
        const query = body.query ?? '';
        const root = /(?:query|mutation)[^{]*\{\s*([A-Za-z_]\w*)/.exec(query)?.[1] ?? '';
        const recorded: GraphQLRequest = { root, query, variables: body.variables ?? {} };
        requests.push(recorded);
        const { status, body: payload } = (overrides[recorded.root] ?? answer)(recorded);
        send(status, payload);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    server.close();
    await once(server, 'close');
  });

  beforeEach(() => {
    requests = [];
    overrides = {};
    vi.stubEnv('MASTRA_INTEGRATIONS_API_URL', baseUrl);
    for (const gate of ['ORDERS', 'GIFT_CARDS', 'MARKETS', 'DISCOUNT_ACTIVATION', 'PUBLISH', 'WEBHOOKS']) {
      vi.stubEnv(`MASTRA_SMOKE_SHOPIFY_ALLOW_${gate}`, undefined);
    }
    vi.stubEnv('MASTRA_SMOKE_SHOPIFY_WEBHOOK_CALLBACK_URL', undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  async function runScenario() {
    const result = await runSmokeTests({
      providers: ['shopify'],
      projectId: `proj_${++projects}`,
      accessToken: 'test-platform-token',
    });
    return result.outcomes[0]!;
  }

  const byRoot = (root: string) => requests.filter(request => request.root === root);

  it('creates discounts far in the future and only probes activation with synthetic ids by default', async () => {
    const outcome = await runScenario();

    // Every discount the run creates starts far enough out that it can never
    // apply to a real cart while it exists.
    const creates = requests.filter(request => request.root.startsWith('discount') && request.root.endsWith('Create'));
    expect(creates.map(create => create.root).sort()).toEqual([
      'discountAutomaticBasicCreate',
      'discountAutomaticBxgyCreate',
      'discountAutomaticFreeShippingCreate',
      'discountCodeBasicCreate',
      'discountCodeBxgyCreate',
      'discountCodeFreeShippingCreate',
    ]);
    for (const create of creates) {
      const startsAt = /"startsAt":"([^"]+)"/.exec(JSON.stringify(create.variables))?.[1];
      expect(startsAt, `${create.root} must send startsAt`).toBeDefined();
      expect(new Date(startsAt!).getTime()).toBeGreaterThan(Date.now() + 300 * 24 * 60 * 60 * 1000);
    }

    // Activation resets startsAt to NOW, so by default it must only ever see
    // synthetic ids — never the ids the store issued to this run.
    const activations = [...byRoot('discountCodeActivate'), ...byRoot('discountAutomaticActivate')];
    expect(activations.length).toBeGreaterThan(0);
    for (const activation of activations) {
      expect(String(activation.variables.id)).toMatch(SYNTHETIC_GID);
      expect(STORE_GIDS.has(String(activation.variables.id))).toBe(false);
    }
    expect(outcome.steps).toContainEqual(
      expect.objectContaining({
        status: 'skip',
        detail: expect.stringContaining('MASTRA_SMOKE_SHOPIFY_ALLOW_DISCOUNT_ACTIVATION'),
      }),
    );

    // Run-created discounts still end the run deactivated and deleted.
    expect(byRoot('discountCodeDeactivate').map(request => request.variables.id)).toContain(DISCOUNT_GIDS.codeBasic);
    expect(byRoot('discountCodeDelete').map(request => request.variables.id)).toEqual(
      expect.arrayContaining([DISCOUNT_GIDS.codeBasic, DISCOUNT_GIDS.codeBxgy, DISCOUNT_GIDS.codeFreeShipping]),
    );
    expect(byRoot('discountAutomaticDelete').map(request => request.variables.id)).toEqual(
      expect.arrayContaining([DISCOUNT_GIDS.autoBasic, DISCOUNT_GIDS.autoBxgy, DISCOUNT_GIDS.autoFreeShipping]),
    );
  });

  it('never publishes the run product by default, probing publish tools with synthetic ids', async () => {
    const outcome = await runScenario();

    const publishes = [...byRoot('publishablePublish'), ...byRoot('publishableUnpublish')];
    expect(publishes.length).toBeGreaterThan(0);
    for (const publish of publishes) {
      expect(String(publish.variables.id)).toMatch(SYNTHETIC_GID);
      expect(String(publish.variables.id)).not.toBe(PRODUCT_GID);
    }
    expect(outcome.steps).toContainEqual(
      expect.objectContaining({
        status: 'skip',
        detail: expect.stringContaining('MASTRA_SMOKE_SHOPIFY_ALLOW_PUBLISH'),
      }),
    );

    // The gated order, gift card, and market chains stay off too: the draft
    // order completion probe may only carry a synthetic id, and the only gift
    // card and market creates are the rejection probes (negative value, blank
    // name) that can never produce a record.
    for (const complete of byRoot('draftOrderComplete')) {
      expect(String(complete.variables.id)).toMatch(SYNTHETIC_GID);
    }
    const giftCardValues = byRoot('giftCardCreate').map(
      request => (request.variables.input as { initialValue?: unknown } | undefined)?.initialValue,
    );
    expect(giftCardValues).toEqual(['-1.00']);
    const marketNames = byRoot('marketCreate').map(
      request => (request.variables.input as { name?: unknown } | undefined)?.name,
    );
    expect(marketNames).toEqual(['']);
  });

  it('activates then deactivates only run-created discounts when MASTRA_SMOKE_SHOPIFY_ALLOW_DISCOUNT_ACTIVATION=1', async () => {
    vi.stubEnv('MASTRA_SMOKE_SHOPIFY_ALLOW_DISCOUNT_ACTIVATION', '1');

    await runScenario();

    const codeActivates = byRoot('discountCodeActivate').map(request => String(request.variables.id));
    const autoActivates = byRoot('discountAutomaticActivate').map(request => String(request.variables.id));
    expect(codeActivates).toEqual([DISCOUNT_GIDS.codeBasic]);
    expect(autoActivates).toEqual([DISCOUNT_GIDS.autoBasic]);

    // Each activation is followed by a deactivation of the same discount, so
    // nothing is left live.
    const order = requests
      .map((request, index) => ({ ...request, index }))
      .filter(request => /^discount(Code|Automatic)(Activate|Deactivate)$/.test(request.root));
    for (const [activateRoot, deactivateRoot, id] of [
      ['discountCodeActivate', 'discountCodeDeactivate', DISCOUNT_GIDS.codeBasic],
      ['discountAutomaticActivate', 'discountAutomaticDeactivate', DISCOUNT_GIDS.autoBasic],
    ] as const) {
      const activate = order.find(request => request.root === activateRoot && request.variables.id === id);
      const deactivate = order.find(
        request => request.root === deactivateRoot && request.index > (activate?.index ?? Infinity),
      );
      expect(activate, `${activateRoot} for ${id}`).toBeDefined();
      expect(deactivate, `${deactivateRoot} after ${activateRoot}`).toBeDefined();
    }
  });

  it('publishes then unpublishes the run product when MASTRA_SMOKE_SHOPIFY_ALLOW_PUBLISH=1', async () => {
    vi.stubEnv('MASTRA_SMOKE_SHOPIFY_ALLOW_PUBLISH', '1');

    await runScenario();

    const publish = requests.findIndex(
      request => request.root === 'publishablePublish' && request.variables.id === PRODUCT_GID,
    );
    const unpublish = requests.findIndex(
      request => request.root === 'publishableUnpublish' && request.variables.id === PRODUCT_GID,
    );
    expect(publish).toBeGreaterThanOrEqual(0);
    expect(unpublish).toBeGreaterThan(publish);
    const input = JSON.stringify(requests[publish]!.variables);
    expect(input).toContain(PUBLICATION_GID);
  });

  it('never registers a webhook by default and sends no uncontrolled callback URL anywhere', async () => {
    const outcome = await runScenario();

    // The create mutation must never reach the wire: any accepted create
    // registers live shop-wide event delivery to an external endpoint.
    expect(byRoot('webhookSubscriptionCreate')).toHaveLength(0);

    // Update/delete are exercised only against synthetic ids that cannot
    // match a real subscription, and the create tool is an explicit skip
    // naming both env vars.
    const probes = [...byRoot('webhookSubscriptionUpdate'), ...byRoot('webhookSubscriptionDelete')];
    expect(probes.length).toBeGreaterThan(0);
    for (const request of probes) {
      expect(String(request.variables.id)).toMatch(SYNTHETIC_GID);
    }
    expect(outcome.steps).toContainEqual(
      expect.objectContaining({
        toolId: 'shopify_create_webhook_subscription',
        status: 'skip',
        detail: expect.stringContaining('MASTRA_SMOKE_SHOPIFY_ALLOW_WEBHOOKS'),
      }),
    );

    // Nothing in any request may point Shopify at a host nobody controls
    // (e.g. example.com): the only absolute URLs on the wire are Shopify's
    // own CDN (media fixtures) and localhost (the webhook probe uri).
    const urls = requests.flatMap(request => collectUrls(request.variables));
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      expect(['cdn.shopify.com', 'localhost'], url).toContain(new URL(url).hostname);
    }
  });

  it('runs the webhook lifecycle against the caller-controlled callback when gated on', async () => {
    vi.stubEnv('MASTRA_SMOKE_SHOPIFY_ALLOW_WEBHOOKS', '1');
    vi.stubEnv('MASTRA_SMOKE_SHOPIFY_WEBHOOK_CALLBACK_URL', 'https://smoke-sink.internal.test/hooks');
    const subscription = (callbackUrl: string) => ({
      id: WEBHOOK_GID,
      topic: 'PRODUCTS_UPDATE',
      callbackUrl,
      format: 'JSON',
    });
    overrides.webhookSubscriptionCreate = request => {
      const callbackUrl = String((request.variables.webhookSubscription as { callbackUrl?: unknown }).callbackUrl);
      return {
        status: 200,
        body: {
          data: { webhookSubscriptionCreate: { webhookSubscription: subscription(callbackUrl), userErrors: [] } },
        },
      };
    };
    overrides.webhookSubscriptionUpdate = request => ({
      status: 200,
      body: {
        data: {
          webhookSubscriptionUpdate: {
            webhookSubscription: {
              id: WEBHOOK_GID,
              topic: 'PRODUCTS_UPDATE',
              uri: String((request.variables.webhookSubscription as { uri?: unknown }).uri),
              format: 'JSON',
            },
            userErrors: [],
          },
        },
      },
    });
    overrides.webhookSubscriptionDelete = request => ({
      status: 200,
      body: {
        data: {
          webhookSubscriptionDelete: { deletedWebhookSubscriptionId: String(request.variables.id), userErrors: [] },
        },
      },
    });

    const outcome = await runScenario();

    // Exactly one subscription, pointed at a run-specific path under the
    // caller's endpoint — never a default or hardcoded host.
    const creates = byRoot('webhookSubscriptionCreate');
    expect(creates).toHaveLength(1);
    const createdUrl = String((creates[0]!.variables.webhookSubscription as { callbackUrl?: unknown }).callbackUrl);
    expect(createdUrl).toMatch(/^https:\/\/smoke-sink\.internal\.test\/hooks\/mastra-smoke\/[A-Za-z0-9-]+$/);

    // The update stays on the same controlled host, and the subscription the
    // run created is deleted at the end.
    const updates = byRoot('webhookSubscriptionUpdate');
    expect(updates).toHaveLength(1);
    expect(String(updates[0]!.variables.id)).toBe(WEBHOOK_GID);
    expect(String((updates[0]!.variables.webhookSubscription as { uri?: unknown }).uri)).toMatch(
      /^https:\/\/smoke-sink\.internal\.test\/hooks\/mastra-smoke\/[A-Za-z0-9-]+\/updated$/,
    );
    expect(byRoot('webhookSubscriptionDelete').map(request => request.variables.id)).toEqual([WEBHOOK_GID]);

    for (const name of ['create webhook subscription', 'update webhook subscription', 'delete webhook subscription']) {
      expect(outcome.steps).toContainEqual(expect.objectContaining({ name, status: 'pass' }));
    }
  });

  it.each([false, true])('only mutates inventory matching the run SKU (match: %s)', async matches => {
    const inventoryId = 'gid://shopify/InventoryItem/701';
    overrides.location = request => {
      if (!request.query.includes('inventoryLevels')) return answer(request);
      return {
        status: 200,
        body: {
          data: {
            location: {
              inventoryLevels: {
                edges: [
                  {
                    node: {
                      id: 'gid://shopify/InventoryLevel/702',
                      quantities: [{ name: 'available', quantity: 20 }],
                      item: {
                        id: inventoryId,
                        sku: matches ? String(request.variables.query).slice(4) : 'unrelated-sku',
                      },
                      location: { id: LOCATION_GID, name: 'Warehouse' },
                    },
                  },
                ],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        },
      };
    };

    const outcome = await runScenario();

    expect(outcome.steps).toContainEqual(expect.objectContaining({ name: 'find inventory level', status: 'pass' }));
    const mutations = requests.filter(request => /mutation/.test(request.query));
    expect(JSON.stringify(mutations).includes(inventoryId)).toBe(matches);
    expect(byRoot('productDelete').map(request => request.variables.input)).toContainEqual({ id: PRODUCT_GID });
  });

  it.each([false, true])(
    'requires the updated product in a successful mutation response (present: %s)',
    async present => {
      overrides.productUpdate = () => ({
        status: 200,
        body: { data: { productUpdate: { ...(present && { product }), userErrors: [] } } },
      });

      const outcome = await runScenario();

      expect(outcome.steps).toContainEqual(
        expect.objectContaining({ name: 'update product', status: present ? 'pass' : 'fail' }),
      );
      expect(byRoot('productDelete')).toHaveLength(1);
    },
  );

  it('fails steps on HTTP-200 userErrors and fails cleanup whose reply shows nothing was deleted', async () => {
    // Shopify reports mutation failures as userErrors inside an HTTP-200
    // reply, and deletes report what they deleted; a resolve alone proves
    // nothing. Both shapes previously recorded false passes.
    overrides.productUpdate = () => ({
      status: 200,
      body: {
        data: { productUpdate: { product, userErrors: [{ field: ['title'], message: 'Title cannot be updated' }] } },
      },
    });
    overrides.productDelete = () => ({
      status: 200,
      body: { data: { productDelete: { deletedProductId: null, userErrors: [] } } },
    });

    const outcome = await runScenario();

    expect(outcome.status).toBe('fail');
    expect(outcome.steps).toContainEqual(
      expect.objectContaining({
        name: 'update product',
        status: 'fail',
        detail: expect.stringContaining('Title cannot be updated'),
      }),
    );
    expect(outcome.steps).toContainEqual(
      expect.objectContaining({
        name: 'delete product',
        status: 'fail',
        detail: expect.stringContaining('no deleted id'),
      }),
    );

    // The failed cleanup is reported as a leak, not swallowed.
    const errorLines = vi.mocked(console.error).mock.calls.map(call => call.map(String).join(' '));
    expect(errorLines.some(line => line.includes('leaked Shopify product'))).toBe(true);
  });
});
