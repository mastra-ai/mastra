import { registerApiRoute } from '@mastra/core/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { convertCustomRoutesToOpenAPIPaths, generateOpenAPIDocument } from './openapi-utils';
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
    const document = generateOpenAPIDocument(
      [
        route('/orders', z.object({ billing: address(), shipping: address() })),
        route('/customers', z.object({ home: address() })),
      ],
      info,
    );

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
    const document = generateOpenAPIDocument(
      [route('/a', z.object({ person: person() })), route('/b', z.object({ person: person() }))],
      info,
    );
    expect(Object.keys(document.components.schemas)).toHaveLength(1);
  });

  it('leaves data that looks like a schema alone', () => {
    const value = { type: 'object', properties: { note: { type: 'string', description: 'x'.repeat(300) } } };
    const document = generateOpenAPIDocument(
      [
        route('/a', z.object({ first: z.any().default(value).describe('The first value') })),
        route('/b', z.object({ second: z.any().default(value).describe('The second value') })),
      ],
      info,
    );
    expect(responseSchemaOf(document.paths, '/a').properties.first.default).toEqual(value);
    expect(responseSchemaOf(document.paths, '/b').properties.second.default).toEqual(value);
  });

  it('shares schemas repeated across custom routes and reuses built-in components', () => {
    const document = generateOpenAPIDocument(
      [route('/orders', z.object({ billing: address(), shipping: address() }))],
      info,
    );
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
    const names = Object.keys(document.components.schemas);
    const paths = convertCustomRoutesToOpenAPIPaths([custom('/x'), custom('/y')], document.components.schemas);
    const all = { ...document.paths, ...paths };
    expect(JSON.stringify({ all, c: document.components }).split('Street name and house number').length - 1).toBe(1);
    expect(names).toHaveLength(1);
    expect(inline(responseSchemaOf(paths, '/x'), document.components.schemas).properties.office.type).toBe('object');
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

  it.each(['$ref', '$dynamicRef'])('keeps a %s that points inside a component working', keyword => {
    const components: Record<string, any> = { Order: order() };
    const city = { [keyword]: '#/components/schemas/Order/properties/billing/properties/city' };
    convertCustomRoutesToOpenAPIPaths([rawRoute('/city', city)], components);
    expect(components.Order.properties.billing.properties.city.type).toBe('string');
  });

  it.each(['#/paths/~1orders~1{id}', '#/paths/~1orders~1%7Bid%7D'])('keeps refs into %s working', path => {
    const pointer = '/get/responses/200/content/application~1json/schema/properties/billing/properties/city';
    const paths = convertCustomRoutesToOpenAPIPaths(
      [rawRoute('/orders/:id', order()), rawRoute('/city', { $ref: path + pointer })],
      {},
    );
    expect(responseSchemaOf(paths, '/orders/{id}').properties.billing.properties.city.type).toBe('string');
  });

  it('keeps schemas under an $id inline', () => {
    const schema = { $id: 'https://example.com/order', ...order() };
    const components: Record<string, any> = { Order: structuredClone(schema) };
    const paths = convertCustomRoutesToOpenAPIPaths([rawRoute('/orders', schema)], components);
    expect(responseSchemaOf(paths, '/orders')).toEqual(schema);
    expect(components).toEqual({ Order: schema });
  });

  it('keeps the built-in spec small, without dangling refs', () => {
    const document = generateOpenAPIDocument(SERVER_ROUTES, info);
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
