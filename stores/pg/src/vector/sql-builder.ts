import { parseFieldKey } from '@mastra/core/utils';
import type {
  BasicOperator,
  NumericOperator,
  ArrayOperator,
  ElementOperator,
  LogicalOperator,
  RegexOperator,
  VectorFilter,
} from '@mastra/core/vector/filter';
import type { PGVectorFilter } from './filter';

type OperatorType =
  | BasicOperator
  | NumericOperator
  | ArrayOperator
  | ElementOperator
  | LogicalOperator
  | '$contains'
  | Exclude<RegexOperator, '$options'>
  | '$size';

type FilterOperator = {
  sql: string;
  needsValue: boolean;
  /**
   * When true, the value produced by `transformValue` is an array whose entries
   * map one-to-one onto the placeholders in `sql` and must be pushed as separate
   * parameters. Without it a returned array is bound as a single parameter
   * (e.g. `$n::text[]`).
   */
  expandValues?: boolean;
  transformValue?: () => any;
};

type OperatorFn = (key: string, paramIndex: number, value?: any) => FilterOperator;

const getTextExtractExpr = (key: string) => {
  const jsonPathKey = parseJsonPathKey(key);
  if (!key.includes('.')) {
    return `metadata->>'${jsonPathKey}'`;
  }
  return `metadata#>>'{${jsonPathKey}}'`;
};

const getJsonExtractExpr = (key: string) => {
  const jsonPathKey = parseJsonPathKey(key);
  if (!key.includes('.')) {
    return `metadata->'${jsonPathKey}'`;
  }
  return `metadata#>'{${jsonPathKey}}'`;
};

/**
 * JSON scalar types Postgres reports through `jsonb_typeof`. Objects and arrays
 * are handled separately because they are compared as whole JSONB values rather
 * than stringified, which is what made `false`/`true`/`0`/`1`/`'false'`/`'1'`
 * collide: a text extraction turns every scalar into a string.
 */
type JsonScalarType = 'string' | 'number' | 'boolean';
type JsonValueType = JsonScalarType | 'null' | 'array' | 'object';

const resolveJsonType = (value: any): JsonValueType => {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'string';
  if (Array.isArray(value)) return 'array';
  return 'object';
};

interface TypedPredicate {
  sql: string;
  /** Whether `sql` contains a placeholder that needs a bound value. */
  hasParam: boolean;
  /** Value to bind for the placeholder (ignored when `hasParam` is false). */
  boundValue: any;
}

/**
 * Builds a type-aware equality predicate for one JSONB value.
 *
 * - `null` matches only an explicit JSON `null` (`jsonb_typeof(...) = 'null'`),
 *   keeping it distinct from a missing key, whose `jsonb_typeof` is SQL NULL.
 * - Strings, booleans and `Date`s (which become ISO 8601 strings) compare through
 *   the text extraction so a B-tree metadata index on `metadata->>'k'` can still
 *   be used, behind a `jsonb_typeof` guard that keeps a stored boolean from
 *   colliding with a string of the same text.
 * - Numbers compare as JSONB, because equality is by value: a stored `1.0`
 *   matches a filter of `1` and `0.10` matches `0.1`, which a text extraction
 *   (comparing the literal spelling) would miss. It is also how `0`/`1` used to
 *   collide with `'0'`/`'1'`.
 * - Arrays compare as whole JSONB values, which gives exact deep equality without
 *   collapsing their elements into text.
 */
function buildTypedEquality(jsonExpr: string, textExpr: string, paramIndex: number, rawValue: any): TypedPredicate {
  const value = rawValue instanceof Date ? rawValue.toISOString() : rawValue;
  const type = resolveJsonType(value);

  if (type === 'null') {
    return { sql: `jsonb_typeof(${jsonExpr}) = 'null'`, hasParam: false, boundValue: undefined };
  }

  if (type === 'string' || type === 'boolean') {
    return {
      sql: `(jsonb_typeof(${jsonExpr}) = '${type}' AND ${textExpr} = $${paramIndex}::text)`,
      hasParam: true,
      boundValue: value,
    };
  }

  return {
    sql: `(jsonb_typeof(${jsonExpr}) = '${type}' AND ${jsonExpr} = $${paramIndex}::jsonb)`,
    hasParam: true,
    // Numbers arrive as raw JS values so Postgres casts them to a JSON number
    // (`1::jsonb`), which compares by value: a stored `1.0` matches `1`. Arrays
    // and objects bind their JSON text for whole-value equality.
    boundValue: type === 'number' ? value : JSON.stringify(value),
  };
}

/**
 * True only for keys that exist and hold a non-null JSON value. A missing key
 * yields SQL NULL for `jsonb_typeof`, which the comparison keeps out of the
 * result under SQL three-valued logic.
 */
const presentNonNullGuard = (jsonExpr: string) => `jsonb_typeof(${jsonExpr}) <> 'null'`;

/**
 * `$eq` / `$ne` factory. Both delegate to the same typed equality predicate; the
 * negated form adds an outer present/non-null guard so `$ne: null` matches only
 * present non-null values (dropping missing keys and explicit `null`).
 */
const createBasicOperator = (symbol: '=' | '!=') => {
  return (key: string, paramIndex: number, value?: any): FilterOperator => {
    const jsonExpr = getJsonExtractExpr(key);
    const predicate = buildTypedEquality(jsonExpr, getTextExtractExpr(key), paramIndex, value);
    const sql = symbol === '=' ? predicate.sql : `(${presentNonNullGuard(jsonExpr)} AND NOT (${predicate.sql}))`;
    return {
      sql,
      needsValue: predicate.hasParam,
      transformValue: () => predicate.boundValue,
    };
  };
};

/**
 * Builds the `$in`/`$nin` predicates for one operand list, reusing the same
 * placeholders both for a stored scalar and for each element of a stored array.
 *
 * The operand list is turned into a bounded number of parameters (at most three:
 * one `text[]` for the string operands, one `text[]` for the boolean operands and
 * one `jsonb[]` for the rest) instead of one parameter per operand, so a large
 * `$in` list cannot exceed Postgres' 65535 bind-parameter limit.
 *
 * Strings and booleans keep the text extraction (so a B-tree index on
 * `metadata->>'k'` can still serve them) behind a `jsonb_typeof` guard; the
 * remaining types compare as JSONB, where equality is by JSON type and by value,
 * so `1` matches a stored `1.0`, a boolean `false` never matches the string
 * `'false'`, and an explicit `null` matches only an explicit `null`.
 */
function buildMembershipOperands(
  jsonExpr: string,
  textExpr: string,
  paramIndex: number,
  value: any,
): { scalarSql: string; elementSql: string; boundValues: any[] } {
  const operands = (Array.isArray(value) ? value : [value]).map((operand: any) =>
    operand instanceof Date ? operand.toISOString() : operand,
  );

  const strings: string[] = [];
  const booleans: string[] = [];
  const jsonOperands: any[] = [];
  for (const operand of operands) {
    if (typeof operand === 'string') strings.push(operand);
    // Booleans keep the text extraction too, so a metadata index on
    // `metadata->>'k'` can still serve them: their JSON text form (`true`/`false`)
    // is unambiguous, and the `jsonb_typeof` guard keeps a stored boolean from
    // matching the same-looking string. They bind as their text form inside the
    // `text[]` parameter.
    else if (typeof operand === 'boolean') booleans.push(String(operand));
    // Numbers keep their raw JS value so they reach `::jsonb` as their numeric
    // form; arrays and objects are serialized so they compare as whole JSONB
    // values, and `null` binds as the JSON literal `null` (a JS `null` in a
    // `jsonb[]` parameter would become SQL NULL and never compare equal).
    else if (typeof operand === 'number') jsonOperands.push(operand);
    else jsonOperands.push(JSON.stringify(operand ?? null));
  }

  const boundValues: any[] = [];
  const scalarParts: string[] = [];
  const elementParts: string[] = [];

  /** Type-guarded `text[]` membership for the operands that keep the text form. */
  const pushTextMembership = (jsonType: 'string' | 'boolean', operands: string[]) => {
    if (operands.length === 0) return;
    boundValues.push(operands);
    const index = paramIndex + boundValues.length - 1;
    scalarParts.push(`(jsonb_typeof(${jsonExpr}) = '${jsonType}' AND ${textExpr} = ANY($${index}::text[]))`);
    elementParts.push(`(jsonb_typeof(arr_elem) = '${jsonType}' AND arr_elem #>> '{}' = ANY($${index}::text[]))`);
  };

  pushTextMembership('string', strings);
  pushTextMembership('boolean', booleans);

  if (jsonOperands.length > 0) {
    boundValues.push(jsonOperands);
    const index = paramIndex + boundValues.length - 1;
    scalarParts.push(`(${jsonExpr} = ANY($${index}::jsonb[]))`);
    elementParts.push(`(arr_elem = ANY($${index}::jsonb[]))`);
  }

  return {
    scalarSql: `(${scalarParts.join(' OR ')})`,
    elementSql: `(${elementParts.join(' OR ')})`,
    boundValues,
  };
}

const createNumericOperator = (symbol: string) => {
  return (key: string, paramIndex: number, value?: any) => {
    const textExtract = getTextExtractExpr(key);
    const jsonExtract = getJsonExtractExpr(key);

    // Check if the value is a number or can be parsed as a number
    const isNumeric =
      typeof value === 'number' || (typeof value === 'string' && !isNaN(Number(value)) && value.trim() !== '');

    // Use numeric comparison for numbers, text comparison for strings/dates
    if (isNumeric) {
      // JSONB metadata is schemaless, so a candidate row may hold a non-numeric
      // value at this path (e.g. { price: 'N/A' }). Casting the column to ::numeric
      // unconditionally makes Postgres raise 22P02 and fail the ENTIRE query instead
      // of that row simply not matching. Guard the cast with jsonb_typeof so only
      // number-typed rows are compared and everything else is excluded, mirroring the
      // $size/$in pattern already used in this file and MongoDB-style range semantics.
      return {
        sql: `(CASE WHEN jsonb_typeof(${jsonExtract}) = 'number' THEN (${textExtract})::numeric ${symbol} $${paramIndex}::numeric ELSE NULL END)`,
        needsValue: true,
      };
    }
    // Use text comparison for strings (including ISO 8601 dates which sort correctly)
    return {
      sql: `${textExtract} ${symbol} $${paramIndex}::text`,
      needsValue: true,
    };
  };
};

/**
 * Pushes an operator's bound value(s) onto the parameter list. Operators with
 * `expandValues` (membership and `$elemMatch`) contribute one parameter per
 * entry, matching their per-operand placeholders; everything else binds its
 * value as a single parameter.
 */
function bindOperatorValues(result: FilterOperator, values: any[], fallbackValue: any): void {
  if (!result.needsValue) return;
  const transformedValue = result.transformValue ? result.transformValue() : fallbackValue;
  if (result.expandValues) {
    values.push(...(transformedValue as any[]));
  } else {
    values.push(transformedValue);
  }
}

function buildElemMatchConditions(value: any, paramIndex: number): { sql: string; values: any[] } {
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('$elemMatch requires an object with conditions');
  }

  const conditions: string[] = [];
  const values: any[] = [];

  function buildFieldCondition(field: string, operator: string, operatorValue: any): string {
    if (operator === '$not') {
      const nested = Object.entries(operatorValue as Record<string, unknown>);
      if (nested.length === 0) {
        throw new Error('$not requires at least one operator');
      }
      return `NOT (COALESCE(${nested.map(([nestedOp, nestedValue]) => buildFieldCondition(field, nestedOp, nestedValue)).join(' AND ')}, FALSE))`;
    }

    const operatorFn = FILTER_OPERATORS[operator as OperatorType];
    if (!operatorFn) {
      throw new Error(`Invalid operator: ${operator}`);
    }
    const scalarElement = field.startsWith('$');
    const result = operatorFn(scalarElement ? '' : field, paramIndex + values.length, operatorValue);

    // Rewrite column references to the current element; scalar arrays have no field key.
    const sql = result.sql
      .replaceAll('metadata->>', 'elem->>')
      .replaceAll('metadata->', 'elem->')
      .replaceAll('metadata#>>', 'elem#>>')
      .replaceAll('metadata#>', 'elem#>')
      .replaceAll('metadata ?', 'elem ?');
    const elementSql = scalarElement
      ? sql.replaceAll("elem->>''", "elem #>> '{}'").replaceAll("elem->''", 'elem')
      : sql;
    bindOperatorValues(result, values, operatorValue);
    return elementSql;
  }

  Object.entries(value).forEach(([field, val]) => {
    const operators: [string, any][] = field.startsWith('$')
      ? [[field, val]]
      : typeof val === 'object' && val !== null && !Array.isArray(val)
        ? Object.entries(val)
        : [['$eq', val]];

    if (operators.length === 0) {
      throw new Error(`$elemMatch field ${field} requires at least one operator`);
    }

    for (const [operator, operatorValue] of operators) {
      conditions.push(buildFieldCondition(field, operator, operatorValue));
    }
  });

  return {
    sql: conditions.join(' AND '),
    values,
  };
}

// Define all filter operators
const FILTER_OPERATORS: Record<OperatorType, OperatorFn> = {
  $eq: createBasicOperator('='),
  $ne: createBasicOperator('!='),
  $gt: createNumericOperator('>'),
  $gte: createNumericOperator('>='),
  $lt: createNumericOperator('<'),
  $lte: createNumericOperator('<='),

  // Array Operators
  $in: (key, paramIndex, value) => {
    const jsonExtract = getJsonExtractExpr(key);
    const textExtract = getTextExtractExpr(key);
    const operands = Array.isArray(value) ? value : [value];

    // MongoDB-style `$in: []` matches nothing.
    if (operands.length === 0) {
      return { sql: 'FALSE', needsValue: false };
    }

    const { scalarSql, elementSql, boundValues } = buildMembershipOperands(jsonExtract, textExtract, paramIndex, value);
    return {
      sql: `(
        CASE
          WHEN jsonb_typeof(${jsonExtract}) = 'array' THEN
            EXISTS (
              SELECT 1 FROM jsonb_array_elements(${jsonExtract}) as arr_elem
              WHERE ${elementSql}
            )
          ELSE ${scalarSql}
        END
      )`,
      needsValue: boundValues.length > 0,
      expandValues: true,
      transformValue: () => boundValues,
    };
  },
  $nin: (key, paramIndex, value) => {
    const jsonExtract = getJsonExtractExpr(key);
    const textExtract = getTextExtractExpr(key);
    const operands = Array.isArray(value) ? value : [value];

    // `$nin: []` keeps the existing present-value behavior (matches any present
    // non-null value), as required by the plan contract.
    if (operands.length === 0) {
      return { sql: presentNonNullGuard(jsonExtract), needsValue: false };
    }

    const { scalarSql, elementSql, boundValues } = buildMembershipOperands(jsonExtract, textExtract, paramIndex, value);
    return {
      sql: `(
        CASE
          WHEN jsonb_typeof(${jsonExtract}) = 'array' THEN
            NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(${jsonExtract}) as arr_elem
              WHERE ${elementSql}
            )
          ELSE (${presentNonNullGuard(jsonExtract)} AND NOT (${scalarSql}))
        END
      )`,
      needsValue: boundValues.length > 0,
      expandValues: true,
      transformValue: () => boundValues,
    };
  },
  $all: (key, paramIndex) => {
    const jsonExtract = getJsonExtractExpr(key);
    return {
      sql: `CASE WHEN array_length($${paramIndex}::text[], 1) IS NULL THEN false
            ELSE (${jsonExtract})::jsonb ?& $${paramIndex}::text[] END`,
      needsValue: true,
    };
  },
  $elemMatch: (key: string, paramIndex: number, value: any): FilterOperator => {
    const { sql, values } = buildElemMatchConditions(value, paramIndex);
    const jsonExtract = getJsonExtractExpr(key);
    return {
      sql: `(
        CASE
          WHEN jsonb_typeof(${jsonExtract}) = 'array' THEN
            EXISTS (
              SELECT 1
              FROM jsonb_array_elements(${jsonExtract}) as elem
              WHERE ${sql}
            )
          ELSE FALSE
        END
      )`,
      needsValue: true,
      expandValues: true,
      transformValue: () => values,
    };
  },
  // Element Operators
  $exists: (key, paramIndex, value) => {
    // `?` only checks top-level keys. Nested paths use `#>`, which yields SQL NULL only when the path is missing
    // (a JSON null value still counts as existing, matching `?` semantics).
    const existsSql = key.includes('.')
      ? `${getJsonExtractExpr(key)} IS NOT NULL`
      : `metadata ? '${parseJsonPathKey(key)}'`;
    return {
      sql: value === false ? `NOT (${existsSql})` : existsSql,
      needsValue: false,
    };
  },

  // Logical Operators
  $and: key => ({ sql: `(${key})`, needsValue: false }),
  $or: key => ({ sql: `(${key})`, needsValue: false }),
  $not: key => ({ sql: `(${key})`, needsValue: false }),
  $nor: key => ({ sql: `NOT (${key})`, needsValue: false }),

  // Regex Operators
  $regex: (key, paramIndex) => {
    const textExtract = getTextExtractExpr(key);
    return {
      sql: `${textExtract} ~ $${paramIndex}`,
      needsValue: true,
    };
  },

  $contains: (key, paramIndex, value: any) => {
    const textExtract = getTextExtractExpr(key);
    const jsonExtract = getJsonExtractExpr(key);
    let sql;
    if (Array.isArray(value)) {
      sql = `(${jsonExtract}) ?& $${paramIndex}`;
    } else if (typeof value === 'string') {
      sql = `${textExtract} ILIKE '%' || $${paramIndex} || '%' ESCAPE '\\'`;
    } else {
      sql = `${textExtract} = $${paramIndex}`;
    }
    return {
      sql,
      needsValue: true,
      transformValue: () =>
        Array.isArray(value) ? value.map(String) : typeof value === 'string' ? escapeLikePattern(value) : value,
    };
  },
  /**
   * $objectContains: Postgres-only operator for true JSONB object containment.
   * Usage: { field: { $objectContains: { ...subobject } } }
   */
  // $objectContains: (key, paramIndex) => ({
  //   sql: `metadata @> $${paramIndex}::jsonb`,
  //   needsValue: true,
  //   transformValue: value => {
  //     const parts = key.split('.');
  //     return JSON.stringify(parts.reduceRight((value, key) => ({ [key]: value }), value));
  //   },
  // }),
  $size: (key: string, paramIndex: number) => {
    const jsonExtract = getJsonExtractExpr(key);
    return {
      sql: `(
      CASE
        WHEN jsonb_typeof(${jsonExtract}) = 'array' THEN
          jsonb_array_length(${jsonExtract}) = $${paramIndex}
        ELSE FALSE
      END
    )`,
      needsValue: true,
    };
  },
};

interface FilterResult {
  sql: string;
  values: any[];
}

const parseJsonPathKey = (key: string) => {
  const parsedKey = key !== '' ? parseFieldKey(key) : '';
  return parsedKey.replace(/\./g, ',');
};

function escapeLikePattern(str: string): string {
  return str.replace(/([%_\\])/g, '\\$1');
}

/**
 * Build a filter query for DELETE operations (no minScore/topK parameters)
 */
export function buildDeleteFilterQuery(filter: PGVectorFilter): FilterResult {
  const values: any[] = [];

  function buildCondition(key: string, value: any, parentPath: string): string {
    // Handle logical operators ($and/$or)
    if (['$and', '$or', '$not', '$nor'].includes(key)) {
      return handleLogicalOperator(key as '$and' | '$or' | '$not' | '$nor', value, parentPath);
    }

    // If condition is not a FilterCondition object, assume it's an equality check.
    // Reuse the typed predicate so shorthand, `$eq` and `$ne` all share the same
    // JSON-type-aware matching (no `false`/`0`/`'false'`/`'1'` collisions, and
    // `null` stays distinct from a missing key).
    if (!value || typeof value !== 'object') {
      const predicate = buildTypedEquality(getJsonExtractExpr(key), getTextExtractExpr(key), values.length + 1, value);
      if (predicate.hasParam) values.push(predicate.boundValue);
      return predicate.sql;
    }

    // Handle operator conditions
    const entries = Object.entries(value);

    // If multiple operators on same field (e.g., { $gte: 20, $lte: 80 }), combine with AND
    if (entries.length > 1) {
      const conditions = entries.map(([operator, operatorValue]) => {
        // Special handling for nested $not
        if (operator === '$not') {
          const nestedEntries = Object.entries(operatorValue as Record<string, unknown>);
          const nestedConditions = nestedEntries
            .map(([nestedOp, nestedValue]) => {
              if (!FILTER_OPERATORS[nestedOp as OperatorType]) {
                throw new Error(`Invalid operator in $not condition: ${nestedOp}`);
              }
              const operatorFn = FILTER_OPERATORS[nestedOp as OperatorType]!;
              const operatorResult = operatorFn(key, values.length + 1, nestedValue);
              bindOperatorValues(operatorResult, values, nestedValue);
              return operatorResult.sql;
            })
            .join(' AND ');
          return `NOT (${nestedConditions})`;
        }

        if (!FILTER_OPERATORS[operator as OperatorType]) {
          throw new Error(`Invalid operator: ${operator}`);
        }
        const operatorFn = FILTER_OPERATORS[operator as OperatorType]!;
        const operatorResult = operatorFn(key, values.length + 1, operatorValue);
        bindOperatorValues(operatorResult, values, operatorValue);
        return operatorResult.sql;
      });
      return conditions.join(' AND ');
    }

    // Single operator case
    const [[operator, operatorValue] = []] = entries;

    // Special handling for nested $not
    if (operator === '$not') {
      const nestedEntries = Object.entries(operatorValue as Record<string, unknown>);
      const conditions = nestedEntries
        .map(([nestedOp, nestedValue]) => {
          if (!FILTER_OPERATORS[nestedOp as OperatorType]) {
            throw new Error(`Invalid operator in $not condition: ${nestedOp}`);
          }
          const operatorFn = FILTER_OPERATORS[nestedOp as OperatorType]!;
          const operatorResult = operatorFn(key, values.length + 1, nestedValue);
          bindOperatorValues(operatorResult, values, nestedValue);
          return operatorResult.sql;
        })
        .join(' AND ');

      return `NOT (${conditions})`;
    }
    const operatorFn = FILTER_OPERATORS[operator as OperatorType]!;
    const operatorResult = operatorFn(key, values.length + 1, operatorValue);
    bindOperatorValues(operatorResult, values, operatorValue);
    return operatorResult.sql;
  }

  function handleLogicalOperator(
    key: '$and' | '$or' | '$not' | '$nor',
    value: VectorFilter[],
    parentPath: string,
  ): string {
    if (key === '$not') {
      // For top-level $not
      const entries = Object.entries(value);
      const conditions = entries
        .map(([fieldKey, fieldValue]) => buildCondition(fieldKey, fieldValue, key))
        .join(' AND ');
      return `NOT (${conditions})`;
    }

    // Handle empty conditions
    if (!value || value.length === 0) {
      switch (key) {
        case '$and':
        case '$nor':
          return 'true'; // Empty $and/$nor match everything
        case '$or':
          return 'false'; // Empty $or matches nothing
        default:
          return 'true';
      }
    }

    const joinOperator = key === '$or' || key === '$nor' ? 'OR' : 'AND';
    const conditions = value.map((f: VectorFilter) => {
      const entries = Object.entries(f || {});
      if (entries.length === 0) return '';

      // The keys of one branch are an implicit AND: `{ a: 1, b: 2 }` matches only when both hold.
      const branchConditions = entries.map(([k, v]) => buildCondition(k, v, parentPath));
      return branchConditions.length === 1 ? branchConditions[0]! : `(${branchConditions.join(' AND ')})`;
    });

    const joined = conditions.join(` ${joinOperator} `);
    const operatorFn = FILTER_OPERATORS[key]!;
    return operatorFn(joined, 0, value).sql;
  }

  if (!filter) {
    return { sql: '', values };
  }

  const conditions = Object.entries(filter)
    .map(([key, value]) => buildCondition(key, value, ''))
    .filter(Boolean)
    .join(' AND ');

  return { sql: conditions ? `WHERE ${conditions}` : '', values };
}

export function buildFilterQuery(filter: PGVectorFilter, minScore: number, topK: number): FilterResult {
  const values = [minScore, topK];

  function buildCondition(key: string, value: any, parentPath: string): string {
    // Handle logical operators ($and/$or)
    if (['$and', '$or', '$not', '$nor'].includes(key)) {
      return handleLogicalOperator(key as '$and' | '$or' | '$not' | '$nor', value, parentPath);
    }

    // If condition is not a FilterCondition object, assume it's an equality check.
    // Reuse the typed predicate so shorthand, `$eq` and `$ne` all share the same
    // JSON-type-aware matching (no `false`/`0`/`'false'`/`'1'` collisions, and
    // `null` stays distinct from a missing key).
    if (!value || typeof value !== 'object') {
      const predicate = buildTypedEquality(getJsonExtractExpr(key), getTextExtractExpr(key), values.length + 1, value);
      if (predicate.hasParam) values.push(predicate.boundValue);
      return predicate.sql;
    }

    // Handle operator conditions
    const entries = Object.entries(value);

    // If multiple operators on same field (e.g., { $gte: 20, $lte: 80 }), combine with AND
    if (entries.length > 1) {
      const conditions = entries.map(([operator, operatorValue]) => {
        // Special handling for nested $not
        if (operator === '$not') {
          const nestedEntries = Object.entries(operatorValue as Record<string, unknown>);
          const nestedConditions = nestedEntries
            .map(([nestedOp, nestedValue]) => {
              if (!FILTER_OPERATORS[nestedOp as OperatorType]) {
                throw new Error(`Invalid operator in $not condition: ${nestedOp}`);
              }
              const operatorFn = FILTER_OPERATORS[nestedOp as OperatorType]!;
              const operatorResult = operatorFn(key, values.length + 1, nestedValue);
              bindOperatorValues(operatorResult, values, nestedValue);
              return operatorResult.sql;
            })
            .join(' AND ');
          return `NOT (${nestedConditions})`;
        }

        if (!FILTER_OPERATORS[operator as OperatorType]) {
          throw new Error(`Invalid operator: ${operator}`);
        }
        const operatorFn = FILTER_OPERATORS[operator as OperatorType]!;
        const operatorResult = operatorFn(key, values.length + 1, operatorValue);
        bindOperatorValues(operatorResult, values, operatorValue);
        return operatorResult.sql;
      });
      return conditions.join(' AND ');
    }

    // Single operator case
    const [[operator, operatorValue] = []] = entries;

    // Special handling for nested $not
    if (operator === '$not') {
      const nestedEntries = Object.entries(operatorValue as Record<string, unknown>);
      const conditions = nestedEntries
        .map(([nestedOp, nestedValue]) => {
          if (!FILTER_OPERATORS[nestedOp as OperatorType]) {
            throw new Error(`Invalid operator in $not condition: ${nestedOp}`);
          }
          const operatorFn = FILTER_OPERATORS[nestedOp as OperatorType]!;
          const operatorResult = operatorFn(key, values.length + 1, nestedValue);
          bindOperatorValues(operatorResult, values, nestedValue);
          return operatorResult.sql;
        })
        .join(' AND ');

      return `NOT (${conditions})`;
    }
    const operatorFn = FILTER_OPERATORS[operator as OperatorType]!;
    const operatorResult = operatorFn(key, values.length + 1, operatorValue);
    bindOperatorValues(operatorResult, values, operatorValue);
    return operatorResult.sql;
  }

  function handleLogicalOperator(
    key: '$and' | '$or' | '$not' | '$nor',
    value: VectorFilter[],
    parentPath: string,
  ): string {
    if (key === '$not') {
      // For top-level $not
      const entries = Object.entries(value);
      const conditions = entries
        .map(([fieldKey, fieldValue]) => buildCondition(fieldKey, fieldValue, key))
        .join(' AND ');
      return `NOT (${conditions})`;
    }

    // Handle empty conditions
    if (!value || value.length === 0) {
      switch (key) {
        case '$and':
        case '$nor':
          return 'true'; // Empty $and/$nor match everything
        case '$or':
          return 'false'; // Empty $or matches nothing
        default:
          return 'true';
      }
    }

    const joinOperator = key === '$or' || key === '$nor' ? 'OR' : 'AND';
    const conditions = value.map((f: VectorFilter) => {
      const entries = Object.entries(f || {});
      if (entries.length === 0) return '';

      // The keys of one branch are an implicit AND: `{ a: 1, b: 2 }` matches only when both hold.
      const branchConditions = entries.map(([k, v]) => buildCondition(k, v, parentPath));
      return branchConditions.length === 1 ? branchConditions[0]! : `(${branchConditions.join(' AND ')})`;
    });

    const joined = conditions.join(` ${joinOperator} `);
    const operatorFn = FILTER_OPERATORS[key]!;
    return operatorFn(joined, 0, value).sql;
  }

  if (!filter) {
    return { sql: '', values };
  }

  const conditions = Object.entries(filter)
    .map(([key, value]) => buildCondition(key, value, ''))
    .filter(Boolean)
    .join(' AND ');

  return { sql: conditions ? `WHERE ${conditions}` : '', values };
}
