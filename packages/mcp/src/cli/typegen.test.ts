import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'json-schema-to-typescript-lite';
import { describe, expect, it, vi } from 'vitest';
import { compileConsumer, compileStrict } from '../client/__fixtures__/typed-client/compile';
import type { SerializableMCPToolCatalog } from '../client/types';
import { MAX_CATALOG_VALUES, MAX_JSON_SCHEMA_NODES, MAX_SCHEMA_VALUES } from '../shared/json-schema-dialect';
import { generateToolTypes, TypegenError } from './typegen';

vi.mock('json-schema-to-typescript-lite', async importOriginal => {
  const original = await importOriginal<typeof import('json-schema-to-typescript-lite')>();
  return { ...original, compile: vi.fn(original.compile) };
});

const fixtureDir = fileURLToPath(new URL('../client/__fixtures__/typed-client/', import.meta.url));
function catalog(inputSchema: unknown, outputSchema?: unknown): SerializableMCPToolCatalog {
  return { test: { tool: { name: 'tool', inputSchema, outputSchema } } };
}

/** Boolean subschemas carry no keywords, so they are invisible to the schema-node budget. */
function booleanProperties(count: number): [string, boolean][] {
  return Array.from({ length: count }, (_, index) => [`p${index}`, true]);
}

function check(source: string, consumer = '') {
  const dir = mkdtempSync(join(fixtureDir, 'generated-'));
  try {
    const file = join(dir, 'contracts.ts');
    const { strict, negative, directives } = compileStrict(source + '\n' + consumer, file);
    expect(strict.error).toBeUndefined();
    expect(strict.stdout + strict.stderr).toBe('');
    expect(strict.status).toBe(0);
    if (directives) {
      expect(negative!.status).toBeGreaterThan(0);
      expect(negative!.stdout.match(/error TS/g)?.length).toBeGreaterThanOrEqual(directives);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const assertions = `
type Input = MCPServers['test']['tools']['tool']['input'];
type Output = MCPServers['test']['tools']['tool']['output'];
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
type IsAny<T> = 0 extends 1 & T ? true : false;
`;

describe('concrete MCP schema generation', () => {
  it.each(['reference/tools/mcp-client.mdx', 'docs/connections/mcp.mdx'])(
    'compiles generated types with the actual %s examples',
    async page => {
      const docs = readFileSync(new URL(`../../../../docs/src/content/en/${page}`, import.meta.url), 'utf8');
      const config = docs.match(/```typescript title="src\/mcp\/client.ts"\n([\s\S]*?)```/)?.[1];
      const call = docs.match(/```typescript title="src\/mcp\/call-weather.ts"\n([\s\S]*?)```/)?.[1];
      expect(config).toBeDefined();
      expect(call).toBeDefined();
      const generated = await generateToolTypes({
        weather: {
          get_weather: {
            name: 'get_weather',
            inputSchema: {
              type: 'object',
              properties: { location: { type: 'string' } },
              required: ['location'],
              additionalProperties: false,
            },
            outputSchema: {
              type: 'object',
              properties: { temperature: { type: 'number' } },
              required: ['temperature'],
              additionalProperties: false,
            },
          },
        },
      });
      const dir = mkdtempSync(join(fixtureDir, 'docs-generated-'));
      try {
        writeFileSync(join(dir, 'mcp-types.generated.ts'), generated.source);
        writeFileSync(join(dir, 'client.ts'), config!.replace("'@mastra/mcp'", "'../../../../index'"));
        const file = join(dir, 'call.ts');
        writeFileSync(file, call!);
        const result = compileConsumer([file]);
        expect(result.stdout + result.stderr).toBe('');
        expect(result.status).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('reuses the complete Wave 1 direct-call contract with generated interfaces', async () => {
    const shape = (properties: Record<string, unknown>, required: string[] = Object.keys(properties)) => ({
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    });
    const { source, warnings } = await generateToolTypes({
      weather: {
        get_weather: {
          name: 'get_weather',
          inputSchema: shape({ location: { type: 'string' } }),
          outputSchema: shape({ temperature: { type: 'number' }, conditions: { type: 'string' } }),
        },
        ping: { name: 'ping', inputSchema: shape({ message: { type: 'string' } }, []) },
      },
      stocks: {
        quote: {
          name: 'quote',
          inputSchema: shape({ symbol: { type: 'string' } }),
          outputSchema: shape({ price: { type: 'number' } }),
        },
      },
    });
    expect(warnings).toEqual([]);
    const consumer = readFileSync(join(fixtureDir, 'consumer.ts'), 'utf8')
      .replace("import type { MCPServers } from './contracts';", '')
      .replaceAll("from '../../../index'", "from '../../../../index'");
    check(source, consumer);
  });

  it.each([
    [{ type: 'string' }, `type A = Assert<Equal<Input,string>>;`],
    [{ enum: ['yes', 'no', null] }, `type A = Assert<Equal<Input,'yes'|'no'|null>>;`],
    [{ const: 'fixed' }, `type A = Assert<Equal<Input,'fixed'>>;`],
    [{ type: ['string', 'null'] }, `type A = Assert<Equal<Input,string|null>>;`],
    [
      { type: 'array', items: { type: 'number' } },
      `const ok: Input = [1,2];\n// @ts-expect-error wrong item\nconst bad: Input = ['a'];`,
    ],
    [
      { type: 'array', items: [{ type: 'string' }, { type: 'number' }], minItems: 2, maxItems: 2 },
      `const ok: Input = ['a',1];\n// @ts-expect-error positional order\nconst bad: Input = [1,'a'];`,
    ],
    [{ anyOf: [{ type: 'string' }, { type: 'number' }] }, `type A = Assert<Equal<Input,string|number>>;`],
    [{ oneOf: [{ type: 'boolean' }, { type: 'null' }] }, `type A = Assert<Equal<Input,boolean|null>>;`],
    [
      {
        allOf: [
          { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
          { type: 'object', properties: { b: { type: 'number' } }, required: ['b'] },
        ],
      },
      `const ok: Input = {a:'a',b:1};\n// @ts-expect-error missing intersection property\nconst bad: Input = {a:'a'};`,
    ],
    [true, `type A = Assert<Equal<Input,unknown>>;`],
    [false, `type A = Assert<Equal<Input,never>>;`],
  ])('strictly compiles schema %#', async (schema, usage) => {
    const result = await generateToolTypes(catalog(schema));
    expect(result.warnings).toEqual([]);
    check(result.source, assertions + usage + '\ntype MissingOutput = Assert<Equal<Output,unknown>>;');
  });

  it.each([true, false, undefined, { type: 'number' }])(
    'preserves additionalProperties %j',
    async additionalProperties => {
      const schema = { type: 'object', ...(additionalProperties === undefined ? {} : { additionalProperties }) };
      const result = await generateToolTypes(catalog(schema));
      check(
        result.source,
        assertions +
          (additionalProperties === false
            ? `type Keys = Assert<Equal<keyof Input,never>>;`
            : `const ok: Input = {extra: 1};\n` +
              (typeof additionalProperties === 'object'
                ? `// @ts-expect-error extra values are numeric\nconst bad: Input = {extra:'x'};`
                : `type NotAny = Assert<Equal<IsAny<Input['extra']>,false>>;`)),
      );
    },
  );

  it('widens the index signature of an object with named and additional properties so it compiles', async () => {
    const result = await generateToolTypes(
      catalog({
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: { type: 'number' },
      }),
    );
    expect(result.warnings).toEqual([
      'Additional properties alongside named properties at server "test" tool "tool" input/schema[0]; index signature widened to unknown',
    ]);
    check(
      result.source,
      assertions +
        `const ok: Input = {name: 'x', extra: 1};\nconst name: string = ({} as Input).name;\n` +
        `// @ts-expect-error name stays a string\nconst bad: Input = {name: 1};`,
    );
  });

  it('isolates root and repeated nested titles, raw tool names and hostile comments', async () => {
    const schema = {
      title: 'WrongRoot',
      description: '*/ export const injected = 1; /*',
      type: 'object',
      properties: { payload: { title: 'Payload', type: 'string' }, 'quoted"\nkey': { type: 'number' } },
      required: ['payload'],
      additionalProperties: false,
    };
    const result = await generateToolTypes({
      ['__proto__']: {
        'get-value': { name: 'get-value', inputSchema: schema },
        get_value: {
          name: 'get_value',
          inputSchema: { ...schema, properties: { payload: { title: 'Payload', type: 'number' } } },
        },
        constructor: { name: 'constructor', inputSchema: true },
      },
      '☁': { default: { name: 'default', inputSchema: schema } },
    });
    expect(result.source).not.toMatch(/WrongRoot|Payload|injected/);
    check(
      result.source,
      `type A = MCPServers['__proto__']['tools']['get-value']['input'];\nconst a: A = {payload:'x'};\n// @ts-expect-error distinct same-normalized tool\nconst b: MCPServers['__proto__']['tools']['get_value']['input'] = a;`,
    );
  });

  it.each(['definitions', '$defs'])('preserves escaped %s local references and recursion', async key => {
    const result = await generateToolTypes(
      catalog({
        type: 'object',
        properties: { value: { $ref: `#/${key}/a~1b~0c` }, next: { $ref: '#' } },
        required: ['value'],
        additionalProperties: false,
        [key]: { 'a/b~c': { type: 'string' } },
      }),
    );
    check(
      result.source,
      assertions +
        `const ok: Input = {value:'a',next:{value:'b'}};\n// @ts-expect-error resolved string\nconst bad: Input = {value:1};`,
    );
  });

  it('is byte-identical for reordered catalogs and deep schema maps without mutation', async () => {
    const input = catalog({
      type: 'object',
      properties: { z: { type: 'number' }, a: { type: 'string' } },
      definitions: { z: { type: 'number' }, a: { type: 'string' } },
      required: ['z', 'a'],
    });
    const reverse = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reverse)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              Object.entries(value)
                .reverse()
                .map(([key, child]) => [key, reverse(child)]),
            )
          : value;
    input.other = { ...input.test };
    input.test!.second = { name: 'second', inputSchema: true };
    const before = JSON.stringify(input);
    const first = await generateToolTypes(input);
    const second = await generateToolTypes(reverse(input) as SerializableMCPToolCatalog);
    expect(first).toEqual(second);
    expect(JSON.stringify(input)).toBe(before);
    check(first.source);
  });

  it('preserves base types for runtime-only validation constraints without emitting their text', async () => {
    const result = await generateToolTypes(
      catalog({
        type: 'object',
        minProperties: 1,
        maxProperties: 4,
        properties: {
          text: { type: 'string', format: 'SECRET */ injected', pattern: 'SECRET', minLength: 1, maxLength: 20 },
          number: {
            type: 'number',
            minimum: 0,
            maximum: 10,
            exclusiveMinimum: -1,
            exclusiveMaximum: 11,
            multipleOf: 0.5,
          },
          array: { type: 'array', items: { type: 'string' }, uniqueItems: true },
        },
        required: ['text', 'number', 'array'],
        additionalProperties: false,
      }),
    );
    expect(result.warnings).toEqual([]);
    expect(result.source).not.toMatch(/SECRET|injected/);
    check(
      result.source,
      assertions +
        `
      type Text = Assert<Equal<Input['text'],string>>;
      type Number = Assert<Equal<Input['number'],number>>;
      type Array = Assert<Equal<Input['array'],string[]>>;
    `,
    );
  });

  it('warns and widens modern tuples rather than silently dropping prefixItems', async () => {
    const result = await generateToolTypes(catalog({ type: 'array', prefixItems: [{ type: 'string' }], items: false }));
    expect(result.warnings).toHaveLength(1);
    check(result.source, assertions + 'type Tuple = Assert<Equal<Input,unknown>>;');
  });

  it('widens only unsupported portions, never trusting custom TypeScript', async () => {
    const result = await generateToolTypes(
      catalog({
        type: 'object',
        properties: {
          good: { type: 'string' },
          bad: { tsType: 'any; export const injected = 1', type: 'string' },
          conditional: { if: { type: 'string' }, then: { const: 'a' } },
        },
        required: ['good', 'bad', 'conditional'],
        additionalProperties: false,
      }),
    );
    expect(result.warnings).toHaveLength(2);
    expect(result.source).not.toContain('injected');
    check(
      result.source,
      assertions +
        `type A = Assert<Equal<Input['bad'],unknown>>; type B = Assert<Equal<Input['good'],string>>; type C = Assert<Equal<IsAny<Input['conditional']>,false>>;`,
    );
  });

  it.each(['https://127.0.0.1:1/SECRET.json', 'file:///SECRET.json', './SECRET.json'])(
    'does not resolve external reference %s',
    async ref => {
      const result = await generateToolTypes(catalog({ $ref: ref }));
      expect(result.warnings).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain('SECRET');
      check(result.source, assertions + 'type A = Assert<Equal<Input,unknown>>;');
    },
  );

  it.each([
    null,
    [],
    { type: 'INVALID' },
    { type: 'any' },
    { properties: [] },
    { required: [1] },
    { required: ['a', 'a'] },
    { enum: [] },
    { minItems: -1 },
    { minItems: 2, maxItems: 1 },
    { exclusiveMinimum: true },
  ])('widens an unusable schema instead of failing the whole run %#', async schema => {
    const result = await generateToolTypes(catalog(schema));
    expect(result.warnings).toHaveLength(1);
    // A widened schema has to name its tool, otherwise the user cannot act on the warning.
    expect(result.warnings[0]).toContain('server "test" tool "tool" input');
    check(result.source, assertions + 'type A = Assert<Equal<Input,unknown>>;');
  });

  it.each([{ deprecated: 'yes' }, { description: 1 }, { examples: {} }])(
    'ignores a malformed annotation without failing or widening %#',
    async schema => {
      // Annotations never reach the emitted type, so a malformed one costs the run nothing.
      const result = await generateToolTypes(catalog(schema));
      expect(result.warnings).toEqual([]);
      check(result.source);
    },
  );

  it.each([
    [{ $ref: '#/missing' }, /^Unresolved local reference "#\/missing" at server "test" tool "tool" input$/],
    [{ $ref: '#' }, /^Unresolvable recursive schema at server "test" tool "tool" input$/],
    [
      { definitions: { x: { $ref: '#/definitions/y' }, y: { $ref: '#/definitions/x' } }, $ref: '#/definitions/x' },
      /^Unresolvable recursive schema at /,
    ],
  ])('fails only on a structural schema problem %#', async (schema, expected) => {
    await expect(generateToolTypes(catalog(schema))).rejects.toThrow(TypegenError);
    await expect(generateToolTypes(catalog(schema))).rejects.toThrow(expected);
  });

  it('never reads reachable external files or servers and explicitly disables resolvers', async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.end('{"type":"string"}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const dir = mkdtempSync(join(fixtureDir, 'external-'));
    const path = join(dir, 'schema.json');
    writeFileSync(path, '{"type":"string"}');
    const read = vi.spyOn(fs, 'readFile');
    const readAsync = vi.spyOn(fs.promises, 'readFile');
    try {
      for (const ref of [path, `http://127.0.0.1:${address.port}/schema.json`]) {
        const result = await generateToolTypes(catalog({ $ref: ref }));
        expect(result.warnings).toHaveLength(1);
        check(result.source, assertions + 'type A = Assert<Equal<Input,unknown>>;');
      }
      expect(requests).toBe(0);
      expect(read.mock.calls.some(args => String(args[0]) === path)).toBe(false);
      expect(readAsync.mock.calls.some(args => String(args[0]) === path)).toBe(false);
      expect(vi.mocked(compile).mock.lastCall?.[2]?.$refOptions).toEqual({
        resolve: { external: false, file: false, http: false },
      });
    } finally {
      read.mockRestore();
      readAsync.mockRestore();
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('degrades a converter failure to unknown without leaking converter text', async () => {
    vi.mocked(compile).mockRejectedValueOnce(new Error('SECRET converter detail'));
    const result = await generateToolTypes(catalog({ type: 'string' }));
    // The converter is a black box, so a tool it refuses degrades to `unknown` and is reported
    // instead of failing generation for every other server.
    expect(result.warnings).toEqual([
      'Schema conversion failed at server "test" tool "tool" input; widened to unknown',
    ]);
    expect(JSON.stringify(result)).not.toContain('SECRET');
    check(result.source, assertions + 'type A = Assert<Equal<Input,unknown>>;');
    const orphaned = await generateToolTypes(
      catalog({ type: 'object', properties: { SECRET: { unsupported: 'SECRET' } } }),
    );
    expect(orphaned.warnings.join()).not.toContain('SECRET');
    check(orphaned.source);
    // An invalid keyword widens the tool rather than failing it, and still leaks no value.
    const widened = await generateToolTypes(catalog({ type: 'object', properties: { SECRET: { type: 'INVALID' } } }));
    expect(widened.warnings).toHaveLength(1);
    expect(widened.warnings.join()).not.toContain('SECRET');
    check(widened.source);
  });

  it('widens a nested schema in place when a schema-valued keyword is not a schema', async () => {
    const result = await generateToolTypes(catalog({ type: 'array', items: 1 }));
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('Schema is not an object at server "test" tool "tool" input');
    check(result.source, assertions + 'type A = Assert<Equal<Input,unknown[]>>;');
  });

  it.each([{ minimum: 'bad' }, { minLength: -1 }])(
    'widens a keyword whose value is outside its allowed shape %#',
    async schema => {
      const result = await generateToolTypes(catalog(schema));
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toMatch(/^Invalid "[a-zA-Z]+" value at server "test" tool "tool" input/);
      check(result.source, assertions + 'type A = Assert<Equal<Input,unknown>>;');
    },
  );

  it.each(['allOf', 'anyOf', 'oneOf'])('rejects unguarded %s reference cycles', async keyword => {
    await expect(generateToolTypes(catalog({ [keyword]: [{ $ref: '#' }] }))).rejects.toThrow(/recursive schema/);
  });

  it('preserves guarded recursive arrays and mutually recursive objects', async () => {
    const array = await generateToolTypes(catalog({ type: 'array', items: { $ref: '#' } }));
    check(
      array.source,
      assertions +
        `const nested: Input = [[], [[]]];\n// @ts-expect-error leaves must be arrays\nconst bad: Input = [1];`,
    );
    const mutual = await generateToolTypes(
      catalog({
        $ref: '#/$defs/a',
        $defs: {
          a: { type: 'object', properties: { b: { $ref: '#/$defs/b' } }, additionalProperties: false },
          b: { type: 'object', properties: { a: { $ref: '#/$defs/a' } }, additionalProperties: false },
        },
      }),
    );
    check(
      mutual.source,
      assertions +
        `const nested: Input = {b:{a:{}}};\n// @ts-expect-error wrong recursive shape\nconst bad: Input = {b:{a:1}};`,
    );
    const viaRoot = await generateToolTypes(
      catalog({
        $ref: '#/$defs/Node',
        $defs: {
          Node: {
            type: 'object',
            properties: { label: { type: 'string' }, children: { type: 'array', items: { $ref: '#/$defs/Node' } } },
            required: ['label'],
            additionalProperties: false,
          },
        },
      }),
    );
    expect(viaRoot.warnings).toEqual([]);
    check(
      viaRoot.source,
      assertions +
        `const tree: Input = {label: 'a', children: [{label: 'b', children: []}]};\n` +
        `// @ts-expect-error children need labels\nconst bad: Input = {label: 'a', children: [{}]};`,
    );
  });

  it('rejects object cycles and bounds deeply nested input', async () => {
    const cycle: Record<string, unknown> = { type: 'object' };
    cycle.properties = { cycle };
    await expect(generateToolTypes(catalog(cycle))).rejects.toThrow(/schema/i);
    let deep: unknown = true;
    for (let i = 0; i < 130; i++) deep = { items: deep };
    await expect(generateToolTypes(catalog(deep))).rejects.toThrow(/schema/i);
  });

  it('widens a schema past the node budget without converting it', async () => {
    vi.mocked(compile).mockClear();
    const properties = Object.fromEntries(
      Array.from({ length: MAX_JSON_SCHEMA_NODES + 1 }, (_, index) => [`p${index}`, { type: 'string' }]),
    );
    const result = await generateToolTypes(catalog({ type: 'object', properties }));
    expect(result.warnings.some(warning => /maximum node count/.test(warning))).toBe(true);
    expect(compile).not.toHaveBeenCalled();
    check(result.source, assertions + 'type A = Assert<Equal<Input,unknown>>;');
  });

  it('widens boolean and annotation subtrees that the node budget ignores', async () => {
    vi.mocked(compile).mockClear();
    // Boolean subschemas carry no validation rules, and annotations are dropped before
    // conversion, but both still have to be copied and walked.
    const booleans = await generateToolTypes(
      catalog({ type: 'object', properties: Object.fromEntries(booleanProperties(MAX_SCHEMA_VALUES)) }),
    );
    const annotations = await generateToolTypes(
      catalog({ type: 'object', examples: Array(MAX_SCHEMA_VALUES + 1).fill('x') }),
    );
    for (const result of [booleans, annotations]) {
      expect(result.warnings.some(warning => /maximum value count/.test(warning))).toBe(true);
      check(result.source, assertions + 'type A = Assert<Equal<Input,unknown>>;');
    }
    expect(compile).not.toHaveBeenCalled();
  });

  it('checks the value budget before walking schema keywords', async () => {
    // Wider than the value budget and deeper than the protocol allows, so the two budgets
    // disagree. The value budget has to win without the schema being walked, which is what keeps
    // an over-budget schema from being expanded by the keyword walk at all.
    let deep: Record<string, unknown> = { type: 'object' };
    for (let index = 0; index < 130; index += 1) {
      deep = { type: 'object', properties: { ...Object.fromEntries(booleanProperties(800)), nested: deep } };
    }
    const result = await generateToolTypes(catalog(deep));
    expect(result.warnings.some(warning => /maximum value count/.test(warning))).toBe(true);
    check(result.source, assertions + 'type A = Assert<Equal<Input,unknown>>;');
  });

  it('widens the rest of a catalogue that exceeds the total value budget', async () => {
    // Each schema stays under the per-schema budget while the catalogue as a whole does not.
    const perSchema = Math.ceil(MAX_CATALOG_VALUES / 11);
    const examples = Array(perSchema).fill('x');
    const tools: SerializableMCPToolCatalog[string] = {};
    for (let index = 0; index < 12; index += 1) {
      tools[`tool${String(index).padStart(2, '0')}`] = {
        name: `tool${index}`,
        inputSchema: { type: 'object', examples },
      };
    }
    const result = await generateToolTypes({ big: tools });
    expect(result.warnings.some(warning => /Catalogue exceeds the maximum value count/.test(warning))).toBe(true);
    check(
      result.source,
      `type Last = MCPServers['big']['tools']['tool11']['input'];
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
type A = Assert<Equal<Last, unknown>>;`,
    );
  });

  it('rejects server identifier and flattened-tool collisions', async () => {
    const tool = { name: 'x', inputSchema: true };
    await expect(generateToolTypes({ 'get-value': {}, get_value: {} })).rejects.toThrow(/collision/);
    await expect(generateToolTypes({ a_b: { c: tool }, a: { b_c: tool } })).rejects.toThrow(/collision/);
  });

  it('supports empty catalogs and empty servers with exact keys', async () => {
    check(
      (await generateToolTypes({})).source,
      'type Empty = keyof MCPServers; const impossible: Empty = null as never;',
    );
    check(
      (await generateToolTypes({ empty: {} })).source,
      `type Tools = keyof MCPServers['empty']['tools']; const impossible: Tools = null as never;`,
    );
  });
});
