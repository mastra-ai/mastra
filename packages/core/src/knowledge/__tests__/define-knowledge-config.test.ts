import { type } from 'arktype';
import { describe, expect, it } from 'vitest';
import * as mini from 'zod/mini';
import { z as z3 } from 'zod/v3';
import { z } from 'zod/v4';
import { InMemoryStore } from '../../storage/mock';
import { defineKnowledgeConfig, Knowledge, knowledgeMemoryScopes } from '../index';

/** Refuses lowercase text from its class alone: nothing in its settings says so. */
const ShoutingString: any = z.core.$constructor('ShoutingString', (inst: any, def: any) => {
  z.ZodString.init(inst, def);
  const parse = inst._zod.parse;
  inst._zod.parse = (payload: any, ctx: any) => {
    const result = parse(payload, ctx);
    if (result.value !== String(result.value).toUpperCase())
      result.issues.push({ code: 'custom', input: result.value, inst });
    return result;
  };
});

const scopes = { 'team:$teamId': { access: [{ principal: 'self', role: 'viewer' as const }] } };
const ticket = z
  .strictObject({
    subject: z.string(),
    priority: z.enum(['normal', 'high']).describe('Support priority'),
    urgent: z.boolean().optional(),
    score: z.number().describe('0 to 1').optional(),
  })
  .describe('A support ticket');
const ticketType = {
  description: 'A support ticket',
  propertiesSchema: {
    type: 'object',
    properties: {
      subject: { type: 'string' },
      priority: { type: 'string', enum: ['high', 'normal'], description: 'Support priority' },
      urgent: { type: 'boolean' },
      score: { type: 'number', description: '0 to 1' },
    },
    required: ['priority', 'subject'],
  },
};
const define = (shape: any, strict: boolean | undefined = true) =>
  defineKnowledgeConfig({ scopes, propertySchemas: { support: { strict, types: { ticket: shape } } } });
const field = (shape: any) => define(z.strictObject({ subject: shape }));

describe('defineKnowledgeConfig', () => {
  it('returns plain config for new Knowledge from a Zod object', () => {
    const knowledge = define(ticket);
    expect(knowledge).toEqual({
      scopes,
      propertySchemas: { support: { strict: true, types: { ticket: ticketType } } },
    });
    expect(JSON.parse(JSON.stringify(knowledge))).toEqual(knowledge);
    expect(knowledge.scopes).not.toBe(scopes);
  });

  it('keeps the label and sensitive mark beside a Zod object', () => {
    const shape = { label: 'Ticket', sensitive: true, propertiesSchema: ticket };
    expect(define(shape).propertySchemas.support!.types!.ticket).toEqual({
      label: 'Ticket',
      sensitive: true,
      ...ticketType,
    });
  });

  it('leaves native schemas unchanged, and gives an empty map without any', () => {
    const native = {
      propertiesSchema: { type: 'object' as const, properties: { at: { type: 'date' as const } } },
      types: { note: { label: 'Note' }, ticket: ticketType as any },
    };
    expect(defineKnowledgeConfig({ scopes, propertySchemas: { native } }).propertySchemas).toEqual({ native });
    expect(defineKnowledgeConfig({ scopes: knowledgeMemoryScopes() })).toEqual({
      scopes: knowledgeMemoryScopes(),
      propertySchemas: {},
    });
  });

  it.each([
    ['refine()', z.string().refine(v => v.length > 0)],
    ['superRefine()', z.string().superRefine(() => {})],
    ['min()', z.string().min(1)],
    ['trim()', z.string().trim()],
    ['email()', z.email()],
    ['uuid()', z.string().uuid()],
    ['int()', z.int()],
    ['number min()', z.number().min(0)],
    ['coerced string', z.coerce.string()],
    ['coerced boolean', z.coerce.boolean()],
    ['transform()', z.string().transform(v => v.length)],
    ['pipe()', z.string().pipe(z.string())],
    ['preprocess()', z.preprocess(v => v, z.string())],
    ['default()', z.string().default('a')],
    ['catch()', z.string().catch('a')],
    ['nullable()', z.string().nullable()],
    ['nullish()', z.string().nullish()],
    ['readonly()', z.string().readonly()],
    ['literal()', z.literal('a')],
    ['union', z.union([z.string(), z.number()])],
    ['numeric enum', z.enum({ A: 1 })],
    ['nested object', z.strictObject({ a: z.string() })],
    ['unbounded list', z.array(z.string())],
    ['date', z.date()],
    ['custom()', z.custom<string>(() => true)],
    ['any', z.any()],
    ['a check inside optional()', z.string().min(1).optional()],
    [
      'a check on optional()',
      z
        .string()
        .optional()
        .refine(() => true),
    ],
    ['exactOptional()', z.exactOptional(z.string())],
    ['a custom class with its own rule', new ShoutingString({ type: 'string' })],
    ['metadata Knowledge has no place for', z.string().meta({ title: 'Subject' })],
    ['a Zod Mini field', mini.string()],
    ['a Zod 3 field', z3.string()],
  ])('refuses %s, naming the field', (_, shape) => {
    expect(() => field(shape)).toThrow(/^support\.ticket\.subject: /);
  });

  it.each([
    ['z.object(), which drops unknown fields', z.object({ a: z.string() })],
    ['z.looseObject()', z.looseObject({ a: z.string() })],
    ['a typed catchall', z.object({ a: z.string() }).catchall(z.string())],
    ['a refined object', z.strictObject({ a: z.string() }).refine(() => true)],
    ['a transformed object', z.strictObject({ a: z.string() }).transform(v => v)],
    ['a value that is not an object', z.string()],
    ['Zod Mini', mini.strictObject({ a: mini.string() })],
    ['Zod 3', z3.object({ a: z3.string() }).strict()],
    ['an ArkType type', type({ '+': 'reject', a: 'string' })],
  ])('refuses %s, naming the type', (_, shape) => {
    expect(() => define(shape)).toThrow(/^support\.ticket: /);
  });

  it('says how to fix a refused rule', () => {
    expect(() => field(z.string().refine(() => true))).toThrow(
      'support.ticket.subject: refine() cannot run in Knowledge; remove it or keep it app-only.',
    );
    expect(() => field(z.string().transform(v => v))).toThrow(
      'support.ticket.subject: transform() cannot run in Knowledge; share the input schema and transform only in the app.',
    );
  });

  it('needs strict: true on the schema, which is what refuses undeclared fields', () => {
    for (const strict of [undefined, false]) {
      expect(() =>
        defineKnowledgeConfig({ scopes, propertySchemas: { support: { strict, types: { ticket } } } }),
      ).toThrow('support.ticket: set support.strict to true');
    }
    expect(() =>
      defineKnowledgeConfig({
        scopes,
        propertySchemas: { support: { strict: true, propertiesSchema: ticket as any } },
      }),
    ).toThrow(/^support: .*types/);
  });

  it('gives the same config when fields or choices are listed in another order', () => {
    const { subject, priority: _, ...rest } = ticket.shape;
    const reordered = z
      .strictObject({ ...rest, priority: z.enum(['high', 'normal']).describe('Support priority'), subject })
      .describe('A support ticket');
    const json = JSON.stringify(define(ticket).propertySchemas.support!.types!.ticket!.propertiesSchema!.required);
    for (const shape of [ticket, reordered, z.toJSONSchema(ticket), z.toJSONSchema(reordered)]) {
      const { propertiesSchema } = define(shape).propertySchemas.support!.types!.ticket!;
      expect(propertiesSchema).toEqual(ticketType.propertiesSchema);
      expect(JSON.stringify(propertiesSchema!.required)).toBe(json);
    }
  });

  it.each(['__proto__', 'constructor', 'toString'])('refuses a field named %s', name => {
    const shape = z.strictObject({ [name]: z.string().optional() });
    const json = JSON.parse(
      `{ "type": "object", "properties": { "${name}": { "type": "string" } }, "additionalProperties": false }`,
    );
    for (const input of [shape, json]) {
      expect(() => define(input)).toThrow(`support.ticket.${name}: every object already has this name; use another.`);
    }
  });

  it('refuses a description over the limit', () => {
    expect(() => field(z.string().describe('x'.repeat(501)))).toThrow(/description must be a string of at most 500/);
  });

  describe('JSON Schema', () => {
    it('gives the same config as the Zod object it was exported from', () => {
      expect(define(z.toJSONSchema(ticket))).toEqual(define(ticket));
      expect(define({ propertiesSchema: z.toJSONSchema(ticket) })).toEqual(define(ticket));
    });

    it('accepts an ArkType export', () => {
      const ark = type({ '+': 'reject', subject: 'string', priority: "'normal' | 'high'", 'urgent?': 'boolean' });
      const { propertiesSchema } = define(ark.toJsonSchema()).propertySchemas.support!.types!.ticket!;
      expect(propertiesSchema!.properties).toEqual({
        subject: { type: 'string' },
        priority: { type: 'string', enum: expect.arrayContaining(['normal', 'high']) },
        urgent: { type: 'boolean' },
      });
      expect([...propertiesSchema!.required!].sort()).toEqual(['priority', 'subject']);
    });

    const closed = (subject: object) => ({
      type: 'object',
      properties: { subject },
      required: ['subject'],
      additionalProperties: false,
    });

    it('refuses extra-field rules that disagree with strict', () => {
      expect(() => define(closed({ type: 'string' }), false)).toThrow('support.ticket: set support.strict to true');
      const { additionalProperties: _, ...open } = closed({ type: 'string' });
      expect(() => define(open)).toThrow(/^support\.ticket: .*additionalProperties/);
      expect(() => define({ ...open, additionalProperties: { type: 'string' } })).toThrow(/additionalProperties/);
      expect(define(open, false).propertySchemas.support!.types!.ticket!.propertiesSchema).toEqual(open);
    });

    it.each([
      ['a format', { type: 'string', format: 'email' }],
      ['a length', { type: 'string', minLength: 1 }],
      ['a reference', { $ref: '#/$defs/subject' }],
      ['a list without maxItems', { type: 'array', items: { type: 'string' } }],
      ['an integer', { type: 'integer' }],
      ['a nullable field', { type: ['string', 'null'] }],
      ['a mixed enum', { enum: ['a', 1] }],
    ])('refuses %s, naming the field', (_, subject) => {
      expect(() => define(closed(subject))).toThrow(/support.*ticket.*subject/);
    });

    it('accepts a list with maxItems', () => {
      const tags = { type: 'array', items: { type: 'string' }, maxItems: 5 };
      expect(define(closed(tags)).propertySchemas.support!.types!.ticket!.propertiesSchema!.properties).toEqual({
        subject: tags,
      });
    });
  });

  it('leaves scopes declared elsewhere to whoever runs the definition', () => {
    const scopes = {
      'team:$orgId:$teamId': {
        belongsTo: 'org:$orgId',
        access: [{ principal: 'org:$orgId', role: 'viewer' as const }],
        pinnedContext: ['org:$orgId#policies'],
      },
    };
    expect(defineKnowledgeConfig({ scopes })).toEqual({ scopes, propertySchemas: {} });
    expect(() => new Knowledge({ scopes, storage: new InMemoryStore() })).toThrow(/declared scope type/);
    const principal = 'org:$other';
    expect(() =>
      defineKnowledgeConfig({ scopes: { 'team:$teamId': { access: [{ principal, role: 'viewer' }] } } }),
    ).toThrow(/can't bind/);
  });

  it('checks the scopes and takes only plain declarations', () => {
    expect(() =>
      defineKnowledgeConfig({ scopes: { 'team:$teamId': { access: [{ principal: 'self', role: 'boss' }] } } } as any),
    ).toThrow(/role/);
    expect(() => defineKnowledgeConfig({ scopes: { 'team:$teamId': { description: () => 'x' } } } as any)).toThrow(
      /plain JSON/,
    );
    expect(() => defineKnowledgeConfig({} as any)).toThrow(/scopes/);
    expect(() => defineKnowledgeConfig({ scopes, storage: new InMemoryStore() } as any)).toThrow(/"storage"/);
    expect(() => defineKnowledgeConfig({ scopes, propertySchemas: { 'importer/tickets': {} } })).toThrow(/schema name/);
  });

  describe('accepts in Knowledge exactly the properties the Zod object accepts', () => {
    const valid = { subject: 'Hi', priority: 'high' };
    const cases: [string, Record<string, unknown>][] = [
      ['all fields', { ...valid, urgent: true, score: 0.5 }],
      ['optional fields left out', valid],
      ['an optional field set to undefined', { ...valid, urgent: undefined }],
      ['false and zero', { ...valid, urgent: false, score: 0 }],
      ['a missing required field', { subject: 'Hi' }],
      ['a required field set to undefined', { ...valid, subject: undefined }],
      ['null', { ...valid, urgent: null }],
      ['a wrong type', { ...valid, subject: 1 }],
      ['an unknown choice', { ...valid, priority: 'low' }],
      ['an undeclared field', { ...valid, extra: 1 }],
      ['a number that is not finite', { ...valid, score: NaN }],
    ];
    it.each(cases)('%s', async (_, properties) => {
      const knowledge = new Knowledge({ ...define(ticket), storage: new InMemoryStore() });
      const accepted = ticket.safeParse(properties).success;
      const scope = 'team:a';
      const facts = { schema: 'support', type: 'ticket', properties };
      const page = await knowledge.upsertPage({ scope, path: 'one', name: 'One', ...facts }).then(
        ({ page }) => page.properties,
        () => 'refused',
      );
      const store = (await knowledge.getStorage()).sequences!;
      const { page: log } = await knowledge.upsertPage({ scope, path: 'log', name: 'Log' });
      await store.markSequence({ pageId: log.id, orderBy: 'timeline', itemSchema: 'support' });
      const item = await store
        .upsertItems({
          sequenceId: log.id,
          items: [
            {
              externalId: 'one',
              writtenBy: 'host',
              occurredAt: new Date(),
              type: 'ticket',
              properties,
              resolvedSchema: await knowledge.schema('support'),
            },
          ],
        })
        .then(
          async () => (await store.listItems({ sequenceId: log.id, limit: 1, read: 'all' })).items[0]!.properties,
          () => 'refused',
        );
      const saved = accepted ? JSON.parse(JSON.stringify(properties)) : 'refused';
      expect(page).toEqual(saved);
      expect(item).toEqual(saved);
    });
  });
});
