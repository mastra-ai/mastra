import { registerApiRoute } from '@mastra/core/server';
import type { ApiRoute } from '@mastra/core/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { convertCustomRoutesToOpenAPIPaths, generateOpenAPIDocument, shareRepeatedSchemas } from './openapi-utils';
import { SERVER_ROUTES } from './routes';
import type { ServerRoute } from './routes';
import { createRoute } from './routes/route-builder';

const info = { title: 'Test', version: '1.0.0' };

const address = () =>
  z.object({
    street: z.string().describe('Street name and house number'),
    city: z.string().describe('City the address is in'),
    country: z.string().describe('Two-letter country code'),
    postcode: z.string().describe('Postal code'),
  });

function route(path: string, responseSchema: z.ZodType) {
  return createRoute({
    method: 'GET',
    path: path as `/${string}`,
    responseType: 'json',
    responseSchema,
    summary: path,
    handler: async () => ({}) as any,
  }) as unknown as ServerRoute;
}

/** Builds a document from built-in and custom routes the way the server does. */
function documentOf(builtIn: ServerRoute[], custom: ApiRoute[] = [], schemas: Record<string, any> = {}) {
  const document = generateOpenAPIDocument(builtIn, info);
  const components = Object.assign(document.components?.schemas ?? {}, schemas);
  Object.assign(document.paths, convertCustomRoutesToOpenAPIPaths(custom, components));
  document.components = { schemas: components };
  shareRepeatedSchemas(document);
  return document;
}

const responseSchemaOf = (paths: any, path: string) =>
  paths[path].get.responses[200].content['application/json'].schema;

/** Replaces every component ref with the component's content. */
function inline(node: any, components: Record<string, any>, seen: string[] = []): any {
  if (Array.isArray(node)) return node.map(child => inline(child, components, seen));
  if (!node || typeof node !== 'object') return node;
  const prefix = '#/components/schemas/';
  if (typeof node.$ref === 'string' && node.$ref.startsWith(prefix)) {
    const name = node.$ref.slice(prefix.length);
    if (!(name in components)) throw new Error(`Dangling ref: ${node.$ref}`);
    if (seen.includes(name)) return { recursive: true };
    return inline(components[name], components, [...seen, name]);
  }
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, inline(value, components, seen)]));
}

describe('shared OpenAPI schemas (#33659)', () => {
  it('writes a schema repeated across routes and properties once', () => {
    const document = documentOf([
      route('/orders', z.object({ billing: address(), shipping: address() })),
      route('/customers', z.object({ home: address() })),
    ]);

    expect(JSON.stringify(document).split('Street name and house number')).toHaveLength(2);
    const order = responseSchemaOf(document.paths, '/orders');
    expect(order.properties.shipping).toEqual(order.properties.billing);
    expect(responseSchemaOf(document.paths, '/customers').properties.home).toEqual(order.properties.billing);
    expect(inline(order, document.components.schemas).properties.billing.properties.city).toEqual({
      type: 'string',
      description: 'City the address is in',
    });
  });

  it('gives no component to a schema that only repeats inside a shared one', () => {
    const person = () => z.object({ name: z.string().describe('Full name'), address: address() });
    const document = documentOf([
      route('/a', z.object({ person: person() })),
      route('/b', z.object({ person: person() })),
    ]);
    expect(Object.keys(document.components.schemas)).toHaveLength(1);
  });

  it('leaves data that looks like a schema alone', () => {
    const value = { type: 'object', properties: { note: { type: 'string', description: 'x'.repeat(300) } } };
    const document = documentOf([
      route('/a', z.object({ first: z.any().default(value).describe('The first value') })),
      route('/b', z.object({ second: z.any().default(value).describe('The second value') })),
    ]);
    expect(responseSchemaOf(document.paths, '/a').properties.first.default).toEqual(value);
    expect(responseSchemaOf(document.paths, '/b').properties.second.default).toEqual(value);
  });

  it('shares schemas repeated across custom routes and reuses built-in components', () => {
    const custom = (path: string) =>
      registerApiRoute(path as `/${string}`, {
        method: 'GET',
        handler: async (c: any) => c.json({}),
        openapi: {
          responses: {
            200: {
              description: 'ok',
              content: { 'application/json': { schema: z.object({ office: address() }) as any } },
            },
          },
        },
      });
    const document = documentOf(
      [route('/orders', z.object({ billing: address(), shipping: address() }))],
      [custom('/x'), custom('/y')],
    );
    expect(JSON.stringify(document).split('Street name and house number')).toHaveLength(2);
    // The address, and the response that both custom routes share.
    expect(Object.keys(document.components.schemas)).toHaveLength(2);
    expect(inline(responseSchemaOf(document.paths, '/x'), document.components.schemas).properties.office.type).toBe(
      'object',
    );
  });

  const rawRoute = (path: string, schema: unknown) =>
    registerApiRoute(path as `/${string}`, {
      method: 'GET',
      handler: async (c: any) => c.json({}),
      openapi: {
        responses: { 200: { description: 'ok', content: { 'application/json': { schema: schema as any } } } },
      },
    });
  const order = () => ({
    type: 'object',
    properties: { billing: z.toJSONSchema(address()), shipping: z.toJSONSchema(address()) },
  });

  it.each([
    ['$ref', '#/components/schemas/Order'],
    ['$dynamicRef', '#/components/schemas/Order'],
    ['$ref', '#/%63omponents/schemas/Order'],
  ])('keeps a %s into %s working', (keyword, component) => {
    const city = { [keyword]: `${component}/properties/billing/properties/city` };
    const document = documentOf([], [rawRoute('/city', city)], { Order: order() });
    expect(document.components.schemas.Order.properties.billing.properties.city.type).toBe('string');
  });

  it("keeps a custom route's ref into a built-in component working", () => {
    const Order = z.object({ billing: address(), shipping: address() }).meta({ id: 'Order' });
    const city = { $ref: '#/components/schemas/Order/properties/billing/properties/city' };
    const document = documentOf([route('/orders', z.object({ order: Order }))], [rawRoute('/city', city)]);
    expect(document.components.schemas.Order.properties.billing.properties.city.type).toBe('string');
  });

  it.each(['#/paths/~1orders~1{id}', '#/paths/~1orders~1%7Bid%7D'])('keeps refs into %s working', path => {
    const pointer = '/get/responses/200/content/application~1json/schema/properties/billing/properties/city';
    const { paths } = documentOf([], [rawRoute('/orders/:id', order()), rawRoute('/city', { $ref: path + pointer })]);
    expect(responseSchemaOf(paths, '/orders/{id}').properties.billing.properties.city.type).toBe('string');
  });

  it('keeps what a path holds besides its operations', () => {
    const document = documentOf([], [rawRoute('/orders', order())]);
    const fields = {
      servers: [{ url: '/' }],
      summary: 'Orders',
      description: 'All orders',
      $ref: '#/components/pathItems/Orders',
      'x-meta': { parameters: 'text', responses: { 200: order() } },
    };
    Object.assign(document.paths['/orders'], structuredClone(fields));
    expect(() => shareRepeatedSchemas(document)).not.toThrow();
    expect(document.paths['/orders']).toMatchObject(fields);
  });

  it('shares schemas repeated in path-level parameters', () => {
    const filter = z.toJSONSchema(z.object({ shipping: address() }));
    const document = documentOf([], [rawRoute('/orders', order())]);
    document.paths['/orders'].parameters = [{ name: 'filter', in: 'query', schema: structuredClone(filter) }];
    document.paths['/customers'] = {
      parameters: [{ name: 'filter', in: 'query', schema: structuredClone(filter) }],
    };
    shareRepeatedSchemas(document);
    const ref = { $ref: '#/components/schemas/OrdersParam_Filter' };
    expect(document.paths['/orders'].parameters[0].schema).toEqual(ref);
    expect(document.paths['/customers'].parameters[0].schema).toEqual(ref);
    expect(inline(ref, document.components.schemas).properties.shipping.properties.city.type).toBe('string');
  });

  it('keeps the dialect of the schema a shared one was taken from', () => {
    const draft07 = 'http://json-schema.org/draft-07/schema#';
    const tuple = () => ({
      type: 'array',
      items: [{ type: 'string' }],
      description: 'A pair of labels, written as a draft-07 tuple. '.repeat(5),
    });
    const draft07Pair = { $schema: draft07, type: 'object', properties: { first: tuple(), second: tuple() } };
    const document = documentOf(
      [],
      [rawRoute('/pairs', draft07Pair), rawRoute('/a', tuple()), rawRoute('/b', tuple())],
    );

    const shared = responseSchemaOf(document.paths, '/pairs').properties.first;
    expect(shared).toEqual(responseSchemaOf(document.paths, '/pairs').properties.second);
    expect(inline(shared, document.components.schemas)).toEqual({ $schema: draft07, ...tuple() });
    // The same body under the document's own dialect gets a component of its own.
    const plain = responseSchemaOf(document.paths, '/a');
    expect(plain).toEqual(responseSchemaOf(document.paths, '/b'));
    expect(plain).not.toEqual(shared);
    expect(inline(plain, document.components.schemas)).toEqual(tuple());
  });

  it.each([
    ['minContains', { type: 'array', contains: { type: 'string' }, minContains: 2 }],
    ['maxContains', { type: 'array', contains: { type: 'string' }, maxContains: 2 }],
    ['dependentRequired', { type: 'object', dependentRequired: { street: ['city'] } }],
    ['unevaluatedProperties', { type: 'object', unevaluatedProperties: false }],
    ['additionalItems', { type: 'array', additionalItems: false }],
    ['a $ref with siblings', { $ref: '#/components/schemas/Label', minLength: 1 }],
  ])('keeps the dialect of a shared child that uses %s', (_, body) => {
    const draft07 = 'http://json-schema.org/draft-07/schema#';
    const child = () => ({ ...structuredClone(body), description: 'A child schema in a draft-07 root. '.repeat(6) });
    const root = { $schema: draft07, type: 'object', properties: { first: child(), second: child() } };
    const document = documentOf([], [rawRoute('/root', root)], { Label: { type: 'string' } });
    const shared = responseSchemaOf(document.paths, '/root').properties.first;
    expect(shared.$ref).toMatch(/^#\/components\/schemas\//);
    expect(document.components.schemas[shared.$ref.split('/').pop()].$schema).toBe(draft07);
  });

  describe('component names', () => {
    const post = (operationId: string, body: unknown) => ({
      post: {
        operationId,
        requestBody: { content: { 'application/json': { schema: structuredClone(body) } } },
        responses: { 200: { description: 'ok' } },
      },
    });
    const shared = (paths: Record<string, any>, schemas: Record<string, any> = {}) => {
      const document: any = { paths, components: { schemas } };
      shareRepeatedSchemas(document);
      return document;
    };
    const addressList = { type: 'array', items: z.toJSONSchema(address()) };

    it('prefers the title of a schema', () => {
      const titled = { title: 'Postal Address', ...z.toJSONSchema(address()) };
      const { components } = shared({ '/a': post('createA', titled), '/b': post('createB', titled) });
      expect(Object.keys(components.schemas)).toEqual(['Postal_Address']);
    });

    it('names a schema after the operation and where it sits', () => {
      const list = { type: 'object', properties: { addresses: addressList } };
      const document = shared({
        '/a': post('createOrder', list),
        '/b': post('createInvoice', { type: 'object', properties: { previous: addressList } }),
        '/c': post('createCustomer', addressList),
        '/d': post('createAddress', addressList.items),
      });
      // The list repeats and so does the address in it; neither is named after the other's parent.
      expect(Object.keys(document.components.schemas).sort()).toEqual([
        'CreateOrderBody_Addresses',
        'CreateOrderBody_Addresses_Items',
      ]);
      expect(document.paths['/c'].post.requestBody.content['application/json'].schema).toEqual({
        $ref: '#/components/schemas/CreateOrderBody_Addresses',
      });
    });

    it('names a schema in a component after the component and where it sits', () => {
      const document = shared(
        { '/a': post('createA', addressList.items) },
        { Schema_3: { anyOf: [addressList.items, { type: 'null' }] } },
      );
      expect(document.components.schemas.Schema_3.anyOf[0]).toEqual({ $ref: '#/components/schemas/Schema_3_AnyOf0' });
      expect(Object.keys(document.components.schemas)).toEqual(['Schema_3', 'Schema_3_AnyOf0']);
    });

    it('derives the operation name from the method and path without an operationId', () => {
      const { paths } = documentOf([], [rawRoute('/orders/:id', order())]);
      expect(responseSchemaOf(paths, '/orders/{id}').properties.billing).toEqual({
        $ref: '#/components/schemas/GetOrdersIdResponse200_Billing',
      });
    });

    it('keeps names unique and the same on every run', () => {
      const paths = () => ({
        '/a': post('createOrder', addressList),
        '/b': post('createOrder', addressList),
      });
      const first = shared(paths(), { CreateOrderBody: { type: 'string' } });
      expect(Object.keys(first.components.schemas)).toEqual(['CreateOrderBody', 'CreateOrderBody_2']);
      expect(shared(paths(), { CreateOrderBody: { type: 'string' } })).toEqual(first);
    });

    it('falls back to a neutral name', () => {
      const titled = { title: '住所', ...z.toJSONSchema(address()) };
      const { components } = shared({
        '/': { parameters: [{ schema: titled }] },
        '/b': { parameters: [{ schema: titled }] },
      });
      expect(Object.keys(components.schemas)).toEqual(['SharedSchema1']);
    });
  });

  it('keeps schemas under an $id inline', () => {
    const schema = { $id: 'https://example.com/order', ...order() };
    const document = documentOf([], [rawRoute('/orders', schema)], { Order: structuredClone(schema) });
    expect(responseSchemaOf(document.paths, '/orders')).toEqual(schema);
    expect(document.components.schemas).toEqual({ Order: schema });
  });

  it('keeps the built-in spec small, without dangling refs', () => {
    const document = documentOf(SERVER_ROUTES);
    const counts = new Map<string, number>();
    const walk = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      const key = JSON.stringify(node);
      if (key.length > 1500 && 'type' in node) counts.set(key, (counts.get(key) ?? 0) + 1);
      Object.values(node).forEach(walk);
    };
    walk(document);
    expect([...counts.values()].filter(count => count > 1)).toEqual([]);
    for (const [, node] of JSON.stringify(document).matchAll(/"\$ref":"#\/components\/schemas\/([^"/]+)/g)) {
      expect(document.components.schemas).toHaveProperty([node!]);
    }
  });
});
