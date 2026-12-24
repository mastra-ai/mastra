import type { PublicSchema } from '@mastra/core/schema';
import { toStandardSchema } from '@mastra/core/schema';
import type { ApiRoute } from '@mastra/core/server';
import { zodToJsonSchema } from '@mastra/core/utils/zod-to-json';
import { standardSchemaToJSONSchema } from '@mastra/schema-compat';
import type { JSONSchema7 } from '@mastra/schema-compat';
import type { ServerRoute } from './routes';

type SchemaApiRoute = Extract<ApiRoute, { readonly _mastraSchemaRoute: true }>;

function isSchemaApiRoute(route: ApiRoute): route is SchemaApiRoute {
  return '_mastraSchemaRoute' in route && route._mastraSchemaRoute === true;
}

interface RouteOpenAPIConfig {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
  path: string;
  summary?: string;
  description?: string;
  tags?: string[];
  pathParamSchema?: PublicSchema<unknown>;
  queryParamSchema?: PublicSchema<unknown>;
  bodySchema?: PublicSchema<unknown>;
  responseSchema?: PublicSchema<unknown>;
  /** Non-2xx responses the route documents, keyed by status code. */
  errorResponses?: Record<number, { description: string; schema: PublicSchema<unknown> }>;
  deprecated?: boolean;
}

export interface OpenAPIRoute {
  summary?: string;
  description?: string;
  tags?: string[];
  deprecated?: boolean;
  requestParams?: {
    path?: PublicSchema<unknown>;
    query?: PublicSchema<unknown>;
  };
  requestBody?: {
    content: {
      'application/json': {
        schema: PublicSchema<unknown>;
      };
    };
  };
  responses: {
    [statusCode: string]: {
      description: string;
      content?: {
        'application/json': {
          schema: PublicSchema<unknown>;
        };
      };
    };
  };
}

/**
 * Generates OpenAPI specification for a single route
 * Extracts path parameters, query parameters, request body, and response schemas
 */
export function generateRouteOpenAPI({
  method,
  path,
  summary,
  description,
  tags = [],
  pathParamSchema,
  queryParamSchema,
  bodySchema,
  responseSchema,
  errorResponses,
  deprecated,
}: RouteOpenAPIConfig): OpenAPIRoute {
  const route: OpenAPIRoute = {
    summary: summary || `${method} ${path}`,
    description,
    tags,
    deprecated,
    responses: {
      200: {
        description: 'Successful response',
      },
    },
  };

  // Add path and query parameters
  if (pathParamSchema || queryParamSchema) {
    route.requestParams = {};

    if (pathParamSchema) {
      route.requestParams.path = pathParamSchema;
    }

    if (queryParamSchema) {
      route.requestParams.query = queryParamSchema;
    }
  }

  // Add request body with raw Zod schema
  if (bodySchema) {
    route.requestBody = {
      content: {
        'application/json': {
          schema: bodySchema,
        },
      },
    };
  }

  // Add response schema with raw Zod schema
  if (responseSchema) {
    route.responses[200] = {
      description: 'Successful response',
      content: {
        'application/json': {
          schema: responseSchema,
        },
      },
    };
  }

  for (const [status, { description, schema }] of Object.entries(errorResponses ?? {})) {
    route.responses[status] = { description, content: { 'application/json': { schema } } };
  }

  return route;
}

/**
 * Helper to convert any PublicSchema to JSON Schema for OpenAPI
 */
export function schemaToJsonSchema(schema: PublicSchema<unknown>, io: 'input' | 'output' = 'output'): JSONSchema7 {
  const standardSchema = toStandardSchema(schema);

  return standardSchemaToJSONSchema(standardSchema, { io });
}

/** Shared `components.schemas` map that route schemas hoist their definitions into. */
export type OpenAPIComponentSchemas = Record<string, any>;

const DEFINITION_KEYWORDS = ['$defs', 'definitions'] as const;
// Names zod generates for unnamed recursive (z.lazy) schemas.
const GENERATED_DEFINITION_NAME = /^__schema\d+$/;

function createComponentSchemas(): OpenAPIComponentSchemas {
  // Null prototype so that a schema id like "__proto__" cannot pollute Object.prototype.
  return Object.create(null);
}

function escapeJsonPointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function componentRef(name: string): string {
  return `#/components/schemas/${escapeJsonPointer(name)}`;
}

function toComponentName(name: string): string {
  // OpenAPI component keys must match ^[a-zA-Z0-9.\-_]+$
  return GENERATED_DEFINITION_NAME.test(name) ? 'Schema' : name.replace(/[^a-zA-Z0-9.\-_]/g, '_') || 'Schema';
}

function containsRootRef(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(containsRootRef);
  if (!node || typeof node !== 'object') return false;
  return Object.entries(node).some(([key, value]) => (key === '$ref' ? value === '#' : containsRootRef(value)));
}

function rewriteRefs(node: unknown, rewrite: (ref: string) => string): any {
  if (Array.isArray(node)) return node.map(child => rewriteRefs(child, rewrite));
  if (!node || typeof node !== 'object') return node;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    result[key] = key === '$ref' && typeof value === 'string' ? rewrite(value) : rewriteRefs(value, rewrite);
  }
  return result;
}

/**
 * Moves the local `$defs`/`definitions` of a standalone JSON Schema into the shared
 * `components.schemas` map and rewrites its local refs to `#/components/schemas/<name>`.
 *
 * A converted schema references its own definitions as `#/definitions/__schema0` (or
 * `#/$defs/Invoice`, or `#` for a recursive root), which only resolves while the schema is
 * the document. Once embedded in the OpenAPI document `#` is the document root, so the refs
 * would dangle. Identical definitions are shared; different ones get a unique name.
 */
export function hoistSchemaDefinitions(schema: unknown, components: OpenAPIComponentSchemas): any {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;

  const root: Record<string, any> = { ...(schema as Record<string, any>) };
  const members: Array<{ pointer: string; base: string; body: unknown }> = [];
  for (const keyword of DEFINITION_KEYWORDS) {
    const definitions = root[keyword];
    if (!definitions || typeof definitions !== 'object') continue;
    delete root[keyword];
    for (const [name, body] of Object.entries(definitions)) {
      members.push({ pointer: `#/${keyword}/${escapeJsonPointer(name)}`, base: toComponentName(name), body });
    }
  }

  const rootIsReferenced = containsRootRef(root) || members.some(member => containsRootRef(member.body));
  if (rootIsReferenced) members.push({ pointer: '#', base: 'Schema', body: root });
  if (members.length === 0) return schema;

  const names = members.map(member => member.base);
  const suffixes = members.map(() => 1);
  const rewrite = (ref: string) => {
    for (let i = 0; i < members.length; i++) {
      const { pointer } = members[i]!;
      if (ref === pointer) return componentRef(names[i]!);
      if (pointer !== '#' && ref.startsWith(`${pointer}/`)) return componentRef(names[i]!) + ref.slice(pointer.length);
    }
    return ref;
  };

  // Pick names until every definition either takes a free name or matches the identical
  // schema already registered under that name. Bodies are compared after ref rewriting, so a
  // recursive definition only matches an existing one with the same shape.
  let bodies: string[];
  for (;;) {
    bodies = members.map(member => JSON.stringify(rewriteRefs(member.body, rewrite)));
    const taken = new Set<string>();
    let conflict = false;
    members.forEach((_, i) => {
      const name = names[i]!;
      const existing = components[name];
      if (taken.has(name) || (existing !== undefined && JSON.stringify(existing) !== bodies[i])) {
        suffixes[i]! += 1;
        names[i] = `${members[i]!.base}_${suffixes[i]}`;
        conflict = true;
      }
      taken.add(name);
    });
    if (!conflict) break;
  }

  members.forEach((_, i) => {
    components[names[i]!] ??= JSON.parse(bodies[i]!);
  });

  return rootIsReferenced ? { $ref: componentRef(names[names.length - 1]!) } : rewriteRefs(root, rewrite);
}

// Shorter schemas stay inline: a ref saves little and makes the document harder to read.
const MIN_SHARED_SCHEMA_LENGTH = 200;
const SCHEMA_MAP_KEYWORDS = new Set(['properties', 'patternProperties', 'dependentSchemas', ...DEFINITION_KEYWORDS]);
const SCHEMA_KEYWORDS = new Set([
  'items',
  'prefixItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'propertyNames',
  'contains',
  'anyOf',
  'oneOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
]);

/**
 * Visits a schema. `location` names where it sits, such as `GetOrdersResponse200_Items`. `dialect` is the
 * `$schema` of the nearest schema around it that declares one, if any.
 */
type SchemaVisitor = (schema: any, location: string, dialect?: string) => any;

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

/** The dialect OpenAPI 3.1 reads a schema in when neither it nor the document names one. */
const OPENAPI_DEFAULT_DIALECT = 'https://json-schema.org/draft/2020-12/schema';
// Assertions and applicators that draft-07, 2019-09 and 2020-12 don't all share: draft-07 ignores the
// ones added later, and 2020-12 ignores the ones it dropped.
const DIALECT_KEYWORDS = new Set([
  'additionalItems',
  'dependencies',
  'dependentRequired',
  'dependentSchemas',
  'minContains',
  'maxContains',
  'contentSchema',
  'prefixItems',
  'unevaluatedItems',
  'unevaluatedProperties',
  '$recursiveRef',
  '$recursiveAnchor',
  '$dynamicRef',
  '$dynamicAnchor',
]);

/**
 * Whether a schema could mean something else under another dialect: it uses a keyword from
 * `DIALECT_KEYWORDS`, a list of `items`, or a `$ref` with siblings, which draft-07 ignores.
 */
function dependsOnDialect(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(dependsOnDialect);
  const entries = Object.entries(node);
  if ('$ref' in node && entries.length > 1) return true;
  return entries.some(
    ([keyword, value]) =>
      DIALECT_KEYWORDS.has(keyword) || (keyword === 'items' && Array.isArray(value)) || dependsOnDialect(value),
  );
}

/** Upper-cases the first letter of each word and drops what separates them: `/orders/{id}` → `OrdersId`. */
function toPascalCase(text: string): string {
  return text
    .split(/[^a-zA-Z0-9]+/)
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join('');
}

/** Rebuilds a schema from its visited subschemas. Data such as `default` and `enum` is kept as is. */
function mapSubschemas(schema: any, location: string, visit: SchemaVisitor, inheritedDialect?: string): any {
  if (!schema || typeof schema !== 'object') return schema;
  // An `$id` sets a new base URI, so refs to the document's components don't resolve inside it.
  if (typeof schema.$id === 'string') return schema;
  const dialect = typeof schema.$schema === 'string' ? schema.$schema : inheritedDialect;
  const result: Record<string, any> = Object.create(null);
  for (const [keyword, value] of Object.entries<any>(schema)) {
    if (SCHEMA_MAP_KEYWORDS.has(keyword) && value && typeof value === 'object') {
      const entries = Object.create(null);
      for (const [key, child] of Object.entries(value)) {
        // A pattern makes a poor name, so name its schema after the keyword.
        const segment = keyword === 'patternProperties' ? 'PatternProperty' : toPascalCase(key);
        entries[key] = visit(child, `${location}_${segment}`, dialect);
      }
      result[keyword] = entries;
    } else if (SCHEMA_KEYWORDS.has(keyword)) {
      const segment = `${location}_${toPascalCase(keyword)}`;
      result[keyword] = Array.isArray(value)
        ? value.map((child, index) => visit(child, `${segment}${index}`, dialect))
        : visit(value, segment, dialect);
    } else {
      result[keyword] = value;
    }
  }
  return result;
}

/** Rebuilds a list of parameters from their visited schemas. */
function mapParameterSchemas(parameters: unknown, location: string, visit: SchemaVisitor): unknown {
  if (!Array.isArray(parameters)) return parameters;
  return parameters.map((parameter: any) => {
    if (!parameter?.schema) return parameter;
    const name = toPascalCase(String(parameter.name ?? ''));
    // Without a path or a parameter name, the location says nothing about the schema.
    const parameterLocation = location || name ? `${location}Param${name ? `_${name}` : ''}` : '';
    return { ...parameter, schema: visit(parameter.schema, parameterLocation) };
  });
}

/** Rebuilds an operation from its visited parameter, request body and response schemas. */
function mapOperationSchemas(operation: any, location: string, visit: SchemaVisitor): any {
  const mapContent = (holder: any, holderLocation: string) => {
    if (!holder?.content) return holder;
    const content: Record<string, any> = {};
    for (const [mediaType, media] of Object.entries<any>(holder.content)) {
      content[mediaType] = media?.schema ? { ...media, schema: visit(media.schema, holderLocation) } : media;
    }
    return { ...holder, content };
  };

  const result = { ...operation };
  if (result.parameters) result.parameters = mapParameterSchemas(result.parameters, location, visit);
  if (result.requestBody) result.requestBody = mapContent(result.requestBody, `${location}Body`);
  if (result.responses) {
    result.responses = Object.fromEntries(
      Object.entries(result.responses).map(([status, response]) => [
        status,
        mapContent(response, `${location}Response${toPascalCase(status)}`),
      ]),
    );
  }
  return result;
}

/**
 * Names the component for a shared schema after the schema itself: its `title`, else where it
 * first sits. Returns undefined when neither gives a usable name.
 */
function sharedComponentName(schema: any, location: string): string | undefined {
  for (const candidate of [schema.title, location]) {
    if (typeof candidate !== 'string') continue;
    const name = candidate.replace(/[^a-zA-Z0-9.\-_]/g, '_').replace(/^_+/, '');
    if (/[a-zA-Z0-9]/.test(name)) return name;
  }
  return undefined;
}

/** Undoes the URI escaping of a ref. */
function decodeRef(ref: string): string {
  try {
    return decodeURIComponent(ref);
  } catch {
    return ref; // A hand-written ref can hold a bare `%`.
  }
}

/**
 * Moves every schema that an OpenAPI document repeats into its components and replaces each copy
 * with a ref. Call it once the document has all its routes: a ref in any of them can point inside
 * a schema of another, which then has to stay as it is.
 */
export function shareRepeatedSchemas(document: any): void {
  // Null-prototype maps so a route path like "__proto__" can't pollute Object.prototype.
  const paths: Record<string, any> = Object.assign(Object.create(null), document.paths);
  const components: OpenAPIComponentSchemas = Object.assign(createComponentSchemas(), document.components?.schemas);

  // A ref can also point inside a component or path. Leave those as they are, so it still resolves.
  const pinned = new Set<string>();
  JSON.stringify([paths, components], (key, value) => {
    if ((key === '$ref' || key === '$dynamicRef') && typeof value === 'string') {
      const [, parent] = /^#(\/components\/schemas\/[^/]+|\/paths\/[^/]+)\//.exec(decodeRef(value)) ?? [];
      if (parent) pinned.add(parent.replace(/~1/g, '/').replace(/~0/g, '~'));
    }
    return value;
  });

  const documentDialect = typeof document.jsonSchemaDialect === 'string' ? document.jsonSchemaDialect : undefined;
  const sensitive = new WeakMap<object, boolean>();
  /** The dialect a schema must carry once moved to a component, when it differs from the document's. */
  const dialectOf = (schema: any, dialect?: string): string | undefined => {
    if (!dialect || typeof schema.$schema === 'string') return undefined;
    if (dialect === (documentDialect ?? OPENAPI_DEFAULT_DIALECT)) return undefined;
    if (!sensitive.has(schema)) sensitive.set(schema, dependsOnDialect(schema));
    return sensitive.get(schema) ? dialect : undefined;
  };

  const keys = new WeakMap<object, string | undefined>();
  const keyOf = (schema: any, dialect?: string): string | undefined => {
    if (!schema || typeof schema !== 'object') return undefined;
    if (!keys.has(schema)) {
      const key = JSON.stringify(schema);
      // Moving a schema with its own base URI or anchor would change what refs resolve to.
      const shareable = key.length >= MIN_SHARED_SCHEMA_LENGTH && !/"\$(?:id|anchor|dynamicAnchor)":/.test(key);
      keys.set(schema, shareable ? key : undefined);
    }
    const key = keys.get(schema);
    // The same body can mean different things under different dialects, such as a list of `items`.
    return key && dialectOf(schema, dialect) ? `${dialect}\n${key}` : key;
  };

  const names = new Map<string, string>();
  const existing = Object.entries(components).filter(([name]) => !pinned.has(`/components/schemas/${name}`));
  for (const [name, schema] of existing) {
    const key = keyOf(schema);
    if (key && !names.has(key)) names.set(key, name);
  }

  const visitAll = (visit: SchemaVisitor) => {
    const visitedComponents = existing.map(([name, schema]) => [name, mapSubschemas(schema, name, visit)] as const);
    const sharedPaths = Object.entries(paths).filter(([path]) => !pinned.has(`/paths/${path}`));
    const visitedPaths = sharedPaths.map(([path, item]) => {
      if (!item || typeof item !== 'object') return [path, item] as const;
      const pathName = toPascalCase(path);
      const visited = Object.create(null);
      for (const [field, value] of Object.entries<any>(item)) {
        if (field === 'parameters') {
          visited[field] = mapParameterSchemas(value, pathName, visit);
        } else if (HTTP_METHODS.has(field) && value && typeof value === 'object' && !Array.isArray(value)) {
          const operationName =
            typeof value.operationId === 'string' && value.operationId
              ? toPascalCase(value.operationId)
              : `${toPascalCase(field)}${pathName}`;
          visited[field] = mapOperationSchemas(value, operationName, visit);
        } else {
          // Everything else, such as `summary`, `servers`, `$ref` and `x-` extensions, stays as it is.
          visited[field] = value;
        }
      }
      return [path, visited] as const;
    });
    return { visitedComponents, visitedPaths };
  };

  // Look inside only the first copy, so a schema that repeats just because its parent does isn't shared.
  const seen = new Set<string>();
  const repeated = new Set<string>();
  const count: SchemaVisitor = (schema, location, dialect) => {
    const key = keyOf(schema, dialect);
    if (key && (seen.has(key) || names.has(key))) {
      repeated.add(key);
      return schema;
    }
    if (key) seen.add(key);
    mapSubschemas(schema, location, count, dialect);
    return schema;
  };
  visitAll(count);

  const share: SchemaVisitor = (schema, location, dialect) => {
    const key = keyOf(schema, dialect);
    if (!key || !repeated.has(key)) return mapSubschemas(schema, location, share, dialect);
    let component = names.get(key);
    if (!component) {
      const base = sharedComponentName(schema, location);
      if (base) {
        component = base;
        for (let suffix = 2; component in components; suffix++) component = `${base}_${suffix}`;
      } else {
        component = 'SharedSchema1';
        for (let counter = 2; component in components; counter++) component = `SharedSchema${counter}`;
      }
      names.set(key, component);
      components[component] = {}; // Reserve the name while the nested schemas are visited.
      // Nested schemas now sit in this component, so they're named after it.
      const shared = mapSubschemas(schema, component, share, dialect);
      // A component is read under the document's dialect, so keep the one this schema was written in.
      const ownDialect = dialectOf(schema, dialect);
      components[component] = ownDialect ? { $schema: ownDialect, ...shared } : shared;
    }
    return { $ref: componentRef(component) };
  };
  const { visitedComponents, visitedPaths } = visitAll(share);
  for (const [name, schema] of visitedComponents) components[name] = schema;
  for (const [path, item] of visitedPaths) paths[path] = item;

  document.paths = paths;
  if (Object.keys(components).length > 0) document.components = { ...document.components, schemas: components };
}

function toComponentSchema(
  schema: PublicSchema<unknown>,
  components?: OpenAPIComponentSchemas,
  io: 'input' | 'output' = 'output',
): any {
  const jsonSchema = schemaToJsonSchema(schema, io);
  return components ? hoistSchemaDefinitions(jsonSchema, components) : jsonSchema;
}

function resolveComponentRef(schema: any, components?: OpenAPIComponentSchemas): any {
  if (!components) return schema;
  const prefix = '#/components/schemas/';
  if (typeof schema?.$ref !== 'string' || !schema.$ref.startsWith(prefix)) return schema;
  return components[schema.$ref.slice(prefix.length).replace(/~1/g, '/').replace(/~0/g, '~')] ?? schema;
}

/**
 * Converts an OpenAPI route spec with PublicSchema to one with JSON Schema
 */
function convertToJsonSchema(spec: OpenAPIRoute, components?: OpenAPIComponentSchemas): any {
  const converted: any = {
    summary: spec.summary,
    description: spec.description,
    tags: spec.tags,
    deprecated: spec.deprecated,
    responses: {},
  };

  const parameters: any[] = [];

  // Convert path parameters
  if (spec.requestParams?.path) {
    const pathSchema = resolveComponentRef(toComponentSchema(spec.requestParams.path, components, 'input'), components);
    const properties = pathSchema.properties || {};

    Object.entries(properties).forEach(([name, schema]) => {
      parameters.push({
        name,
        in: 'path',
        required: true,
        description: (schema as any).description || `The ${name} parameter`,
        schema,
      });
    });
  }

  // Convert query parameters
  if (spec.requestParams?.query) {
    const querySchema = resolveComponentRef(
      toComponentSchema(spec.requestParams.query, components, 'input'),
      components,
    );
    const properties = querySchema.properties || {};
    const required = querySchema.required || [];

    Object.entries(properties).forEach(([name, schema]) => {
      parameters.push({
        name,
        in: 'query',
        required: required.includes(name),
        description: (schema as any).description || `Query parameter: ${name}`,
        schema,
      });
    });
  }

  if (parameters.length > 0) {
    converted.parameters = parameters;
  }

  // Convert request body
  if (spec.requestBody?.content?.['application/json']?.schema) {
    converted.requestBody = {
      required: true,
      content: {
        'application/json': {
          schema: toComponentSchema(spec.requestBody.content['application/json'].schema, components, 'input'),
        },
      },
    };
  }

  // Convert response schemas
  Object.entries(spec.responses).forEach(([statusCode, response]) => {
    converted.responses[statusCode] = {
      description: response.description,
    };

    if (response.content?.['application/json']?.schema) {
      converted.responses[statusCode].content = {
        'application/json': {
          schema: toComponentSchema(response.content['application/json'].schema, components),
        },
      };
    }
  });

  return converted;
}

/**
 * Generates a complete OpenAPI 3.1.0 document from server routes
 * @param routes - Array of ServerRoute objects with OpenAPI specifications
 * @param info - API metadata (title, version, description)
 * @returns Complete OpenAPI 3.1.0 document
 */
export function generateOpenAPIDocument(
  routes: readonly ServerRoute[],
  info: { title: string; version: string; description?: string },
): any {
  // Use a null-prototype map so that route paths like "__proto__" cannot
  // pollute Object.prototype via the assignment below.
  const paths: Record<string, any> = Object.create(null);
  const componentSchemas = createComponentSchemas();

  // Build paths object from routes
  // Convert Express-style :param to OpenAPI-style {param}
  routes.forEach(route => {
    if (!route.openapi) return;

    const openapiPath = route.path.replace(/:(\w+)/g, '{$1}');
    if (!paths[openapiPath]) {
      paths[openapiPath] = Object.create(null);
    }

    // Convert Zod schemas to JSON Schema
    paths[openapiPath][route.method.toLowerCase()] = convertToJsonSchema(route.openapi, componentSchemas);
  });

  return {
    openapi: '3.1.0',
    info: {
      title: info.title,
      version: info.version,
      description: info.description,
    },
    paths,
    ...(Object.keys(componentSchemas).length > 0 && { components: { schemas: componentSchemas } }),
  };
}

/**
 * Converts custom API routes with DescribeRouteOptions to OpenAPI path entries.
 * The DescribeRouteOptions from hono-openapi extends OpenAPIV3_1.OperationObject,
 * so it already has the standard OpenAPI structure (parameters, requestBody, responses, etc.).
 *
 * @param routes - Array of ApiRoute objects with optional openapi specifications
 * @param componentSchemas - The document's `components.schemas` map. Nested schema definitions are
 * hoisted into it and referenced as `#/components/schemas/<name>`, so the caller must serve it.
 * When omitted, schemas are left as converted (definitions stay nested), so no ref can point at a
 * component the caller never serves. Callers that serve the returned paths in an OpenAPI document
 * should pass a map and emit it as `components.schemas`; otherwise refs stay schema-relative
 * (for example `#/$defs/Invoice`) and do not resolve from the document root.
 * @returns OpenAPI paths object to be merged into the main spec
 */
export function convertCustomRoutesToOpenAPIPaths(
  routes: ApiRoute[],
  componentSchemas?: OpenAPIComponentSchemas,
): Record<string, any> {
  // Null-prototype maps so a route path like "__proto__" can't pollute Object.prototype.
  const paths: Record<string, any> = Object.create(null);
  const hoist = (schema: unknown) => (componentSchemas ? hoistSchemaDefinitions(schema, componentSchemas) : schema);

  for (const route of routes) {
    // Skip routes without openapi metadata or routes marked as hidden
    if (!route.openapi || route.openapi.hide) {
      continue;
    }

    // Skip routes with method 'ALL' as they don't map well to OpenAPI
    if (route.method === 'ALL') {
      continue;
    }

    // Convert Express-style :param to OpenAPI-style {param}
    const openapiPath = route.path.replace(/:(\w+)/g, '{$1}');

    if (!paths[openapiPath]) {
      paths[openapiPath] = Object.create(null);
    }

    const method = route.method.toLowerCase();

    if (isSchemaApiRoute(route)) {
      paths[openapiPath][method] = convertToJsonSchema(route.openapi as OpenAPIRoute, componentSchemas);
      continue;
    }

    const openapi = route.openapi;

    // Build the OpenAPI operation object from DescribeRouteOptions
    // DescribeRouteOptions extends OpenAPIV3_1.OperationObject, so it already has:
    // - summary, description, tags, deprecated, externalDocs, operationId
    // - parameters (array of OpenAPIV3_1.ParameterObject)
    // - requestBody (OpenAPIV3_1.RequestBodyObject)
    // - responses (OpenAPIV3_1.ResponsesObject)
    // - security, servers, callbacks
    const operation: Record<string, any> = {
      summary: openapi.summary || `${route.method} ${route.path}`,
      description: openapi.description,
      tags: openapi.tags || ['custom'],
      deprecated: openapi.deprecated,
      externalDocs: openapi.externalDocs,
      security: openapi.security,
      servers: openapi.servers,
    };

    // Copy parameters directly if provided (already in OpenAPI format)
    if (openapi.parameters && Array.isArray(openapi.parameters)) {
      operation.parameters = openapi.parameters.map((param: any) => {
        // Convert Zod schemas in parameter schemas if needed
        if (param.schema && typeof param.schema === 'object' && '_def' in param.schema) {
          return {
            ...param,
            schema: hoist(zodToJsonSchema(param.schema, 'openApi3', 'none')),
          };
        }
        return param;
      });
    }

    // Handle request body - convert Zod schemas if needed
    if (openapi.requestBody) {
      const requestBody = openapi.requestBody as any;
      operation.requestBody = { ...requestBody };

      // Convert Zod schemas in requestBody content
      if (requestBody.content) {
        operation.requestBody.content = {};
        for (const [mediaType, mediaContent] of Object.entries(requestBody.content as Record<string, any>)) {
          if (mediaContent?.schema && typeof mediaContent.schema === 'object' && '_def' in mediaContent.schema) {
            operation.requestBody.content[mediaType] = {
              ...mediaContent,
              schema: hoist(zodToJsonSchema(mediaContent.schema, 'openApi3', 'none')),
            };
          } else {
            operation.requestBody.content[mediaType] = mediaContent;
          }
        }
      }
    }

    // Handle responses - convert Zod schemas if needed
    if (openapi.responses) {
      operation.responses = {};
      for (const [statusCode, response] of Object.entries(openapi.responses as Record<string, any>)) {
        if (!response) continue;

        // Handle reference objects
        if ('$ref' in response) {
          operation.responses[statusCode] = response;
          continue;
        }

        operation.responses[statusCode] = { ...response };

        // Convert Zod schemas in response content
        if (response.content) {
          operation.responses[statusCode].content = {};
          for (const [mediaType, mediaContent] of Object.entries(response.content as Record<string, any>)) {
            if (mediaContent?.schema && typeof mediaContent.schema === 'object' && '_def' in mediaContent.schema) {
              operation.responses[statusCode].content[mediaType] = {
                ...mediaContent,
                schema: hoist(zodToJsonSchema(mediaContent.schema, 'openApi3', 'none')),
              };
            } else {
              operation.responses[statusCode].content[mediaType] = mediaContent;
            }
          }
        }
      }
    } else {
      // Provide default response if none specified
      operation.responses = {
        200: {
          description: 'Successful response',
        },
      };
    }

    // Remove undefined values
    Object.keys(operation).forEach(key => {
      if (operation[key] === undefined) {
        delete operation[key];
      }
    });

    paths[openapiPath][method] = operation;
  }

  return paths;
}
