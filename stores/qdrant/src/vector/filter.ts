import { BaseFilterTranslator } from '@mastra/core/vector/filter';
import type {
  VectorFilter,
  LogicalOperator,
  OperatorSupport,
  OperatorValueMap,
  LogicalOperatorValueMap,
  BlacklistedRootOperators,
} from '@mastra/core/vector/filter';

type QdrantOperatorValueMap = Omit<OperatorValueMap, '$options' | '$elemMatch'> & {
  /**
   * $count: Filter by array length or value count.
   * Example: { tags: { $count: { gt: 2 } } }
   */
  $count: {
    $gt?: number;
    $gte?: number;
    $lt?: number;
    $lte?: number;
    $eq?: number;
  };

  /**
   * $geo: Geospatial filter.
   * Example: { location: { $geo: { type: 'geo_radius', center: [lon, lat], radius: 1000 } } }
   */
  $geo: {
    type: string;
    [key: string]: any;
  };

  /**
   * $hasId: Filter by point IDs.
   * Allowed at root level.
   * Example: { $hasId: '123' } or { $hasId: ['123', '456'] }
   */
  $hasId: string | string[];

  /**
   * $nested: Nested object filter.
   * Example: { metadata: { $nested: { key: 'foo', filter: { $eq: 'bar' } } } }
   */
  $nested: {
    // Additional properties depend on the nested object structure
    [key: string]: any;
  };

  /**
   * $hasVector: Filter by vector existence or field.
   * Allowed at root level.
   * Example: { $hasVector: true } or { $hasVector: 'vector_field' }
   */
  $hasVector: boolean | string;

  /**
   * $datetime: RFC 3339 datetime range.
   * Example: { createdAt: { $datetime: { gte: '2024-01-01T00:00:00Z' } } }
   */
  $datetime: {
    key?: string;
    range?: {
      gt?: Date | string;
      gte?: Date | string;
      lt?: Date | string;
      lte?: Date | string;
      eq?: Date | string;
    };
  };

  /**
   * $null: Check if a field is null.
   * Example: { metadata: { $null: true } }
   */
  $null: boolean;

  /**
   * $empty: Check if an array or object field is empty.
   * Example: { tags: { $empty: true } }
   */
  $empty: boolean;
};

type QdrantLogicalOperatorValueMap = Omit<LogicalOperatorValueMap, '$nor'>;

type QdrantBlacklistedRootOperators =
  | BlacklistedRootOperators
  | '$count'
  | '$geo'
  | '$nested'
  | '$datetime'
  | '$null'
  | '$empty';

export type QdrantVectorFilter = VectorFilter<
  keyof QdrantOperatorValueMap,
  QdrantOperatorValueMap,
  QdrantLogicalOperatorValueMap,
  QdrantBlacklistedRootOperators
>;

/**
 * Translates MongoDB-style filters to Qdrant compatible filters.
 *
 * Key transformations:
 * - $and -> must
 * - $or -> should
 * - $not -> must_not
 * - { field: { $op: value } } -> { key: field, match/range: { value/gt/lt: value } }
 *
 * Custom operators (Qdrant-specific):
 * - $count -> values_count (array length/value count)
 * - $geo -> geo filters (box, radius, polygon)
 * - $hasId -> has_id filter
 * - $nested -> nested object filters
 * - $hasVector -> vector existence check
 * - $datetime -> RFC 3339 datetime range
 * - $null -> is_null check
 * - $empty -> is_empty check
 */
export class QdrantFilterTranslator extends BaseFilterTranslator<QdrantVectorFilter> {
  protected override isLogicalOperator(key: string): key is LogicalOperator {
    return super.isLogicalOperator(key) || key === '$hasId' || key === '$hasVector';
  }

  protected override getSupportedOperators(): OperatorSupport {
    return {
      ...BaseFilterTranslator.DEFAULT_OPERATORS,
      logical: ['$and', '$or', '$not'],
      array: ['$in', '$nin', '$all'],
      regex: ['$regex'],
      element: ['$exists'],
      custom: ['$count', '$geo', '$nested', '$datetime', '$null', '$empty', '$hasId', '$hasVector'],
    };
  }

  protected override isOperator(key: string): key is any {
    // $not can be both a logical operator and a field-level operator
    // When used at field level like { field: { $not: { $gt: 5 } } }, treat it as an operator
    return super.isOperator(key) || key === '$not';
  }

  translate(filter?: QdrantVectorFilter): QdrantVectorFilter {
    if (this.isEmpty(filter)) return filter;
    this.validateFilter(filter);
    return this.translateNode(filter);
  }

  private createCondition(type: string, value: any, fieldKey?: string) {
    const condition = { [type]: value };
    return fieldKey ? { key: fieldKey, ...condition } : condition;
  }

  private translateNode(node: QdrantVectorFilter, isNested: boolean = false, fieldKey?: string): any {
    if (!this.isEmpty(node) && !!node && typeof node === 'object' && 'must' in node) {
      return node;
    }

    if (this.isPrimitive(node) || node instanceof Date) {
      if (node === null) {
        return { is_null: { key: fieldKey } };
      }
      return this.createCondition('match', { value: this.normalizeComparisonValue(node) }, fieldKey);
    }

    if (this.isRegex(node)) {
      throw new Error('Direct regex pattern format is not supported in Qdrant');
    }

    if (Array.isArray(node)) {
      return node.length === 0
        ? { is_empty: { key: fieldKey } }
        : this.createCondition('match', { any: this.normalizeArrayValues(node) }, fieldKey);
    }

    const entries = Object.entries(node as Record<string, any>);

    // Handle logical operators first (but not $not when we have a fieldKey - that's handled as a field operator)
    const logicalResult = this.handleLogicalOperators(entries, isNested, fieldKey);
    if (logicalResult) {
      return logicalResult;
    }

    // Handle field conditions
    const { conditions, range, matchCondition } = this.handleFieldConditions(entries, fieldKey);

    if (Object.keys(range).length > 0) {
      conditions.push({ key: fieldKey, range });
    }

    if (matchCondition) {
      conditions.push({ key: fieldKey, match: matchCondition });
    }

    return this.buildFinalConditions(conditions, isNested);
  }

  private buildFinalConditions(conditions: any[], isNested: boolean): any {
    if (conditions.length === 0) {
      return {};
    } else if (conditions.length === 1 && isNested) {
      return conditions[0];
    }
    return { must: conditions };
  }

  private handleLogicalOperators(entries: [string, any][], isNested: boolean, fieldKey?: string): any | null {
    const firstKey = entries[0]?.[0];

    // When we have a fieldKey and see $not, it's a field-level $not operator, not a logical operator
    // Let handleFieldConditions handle it via the _specialNot path
    if (firstKey === '$not' && fieldKey) {
      return null;
    }

    // Mixed logical and field keys at the same level must be combined with AND.
    // Without this, a logical key in any position drops or corrupts its siblings.
    if (entries.length > 1) {
      const isLogicalEntry = ([key]: [string, any]) =>
        this.isLogicalOperator(key) && !this.isCustomOperator(key) && !(key === '$not' && fieldKey);
      const hasLogical = entries.some(isLogicalEntry);
      const hasField = entries.some(([key]) => !this.isLogicalOperator(key));

      if (hasLogical && hasField) {
        return {
          must: entries.map(([key, value]) => this.translateNode({ [key]: value } as QdrantVectorFilter, true)),
        };
      }
    }

    if (firstKey && this.isLogicalOperator(firstKey) && !this.isCustomOperator(firstKey)) {
      const [key, value] = entries[0]!;
      const qdrantOp = this.getQdrantLogicalOp(key);
      return {
        [qdrantOp]: Array.isArray(value)
          ? value.map(v => this.translateNode(v, true))
          : [this.translateNode(value, true)],
      };
    }

    if (
      entries.length > 1 &&
      !isNested &&
      entries.every(([key]) => !this.isOperator(key) && !this.isCustomOperator(key))
    ) {
      return {
        must: entries.map(([key, value]) => this.translateNode(value, true, key)),
      };
    }

    return null;
  }

  private handleFieldConditions(
    entries: [string, any][],
    fieldKey?: string,
  ): { conditions: any[]; range: Record<string, any>; matchCondition: Record<string, any> | null } {
    const conditions = [];
    let range: Record<string, any> = {};
    let matchCondition: Record<string, any> | null = null;

    for (const [key, value] of entries) {
      if (this.isCustomOperator(key)) {
        const customOp = this.translateCustomOperator(key, value, fieldKey);
        conditions.push(customOp);
      } else if (this.isOperator(key)) {
        const opResult = this.translateOperatorValue(key, value);

        // Handle special markers for operators that need custom handling
        if (opResult._specialNull) {
          // $eq: null -> use is_null
          conditions.push({ is_null: { key: fieldKey } });
        } else if (opResult._specialNotNull) {
          // $ne: null -> use must_not with is_null
          conditions.push({ must_not: [{ is_null: { key: fieldKey } }] });
        } else if (opResult._specialNe) {
          // $ne: value -> use must_not with match
          conditions.push({
            must_not: [{ key: fieldKey, match: { value: opResult._specialNe } }],
          });
        } else if (opResult._specialNin) {
          // $nin: [values] -> use must_not with match any
          conditions.push({
            must_not: [{ key: fieldKey, match: { any: opResult._specialNin } }],
          });
        } else if (opResult._specialAll) {
          // $all: [values] -> create multiple match conditions joined with must
          for (const val of opResult._specialAll) {
            conditions.push({ key: fieldKey, match: { value: val } });
          }
        } else if (opResult._specialExists) {
          // $exists: true -> field must not be null or empty
          conditions.push({
            must_not: [{ is_null: { key: fieldKey } }, { is_empty: { key: fieldKey } }],
          });
        } else if (opResult._specialNotExists) {
          // $exists: false -> field must be null or empty
          conditions.push({
            should: [{ is_null: { key: fieldKey } }, { is_empty: { key: fieldKey } }],
          });
        } else if (opResult._specialNot) {
          // $not: { operator: value } -> translate inner condition and wrap in must_not
          const innerResult = this.translateNode(opResult._specialNot, true, fieldKey);
          conditions.push({ must_not: [innerResult] });
        } else if (opResult.range) {
          Object.assign(range, opResult.range);
        } else {
          matchCondition = opResult;
        }
      } else {
        const nestedKey = fieldKey ? `${fieldKey}.${key}` : key;
        const nestedCondition = this.translateNode(value, true, nestedKey);

        if (nestedCondition.must) {
          conditions.push(...nestedCondition.must);
        } else if (!this.isEmpty(nestedCondition)) {
          conditions.push(nestedCondition);
        }
      }
    }

    return { conditions, range, matchCondition };
  }

  private translateCustomOperator(op: string, value: any, fieldKey?: string): any {
    switch (op) {
      case '$count':
        const countConditions = Object.entries(value).reduce(
          (acc, [k, v]) => ({
            ...acc,
            [k.replace('$', '')]: v,
          }),
          {},
        );
        return { key: fieldKey, values_count: countConditions };
      case '$geo':
        const geoOp = this.translateGeoFilter(value.type, value);
        return { key: fieldKey, ...geoOp };
      case '$hasId':
        return { has_id: Array.isArray(value) ? value : [value] };
      case '$nested':
        return {
          nested: {
            key: fieldKey,
            filter: this.translateNode(value),
          },
        };
      case '$hasVector':
        return { has_vector: value };
      case '$datetime':
        return {
          key: fieldKey,
          range: this.normalizeDatetimeRange(value.range),
        };
      case '$null':
        return { is_null: { key: fieldKey } };
      case '$empty':
        return { is_empty: { key: fieldKey } };
      default:
        throw new Error(`Unsupported custom operator: ${op}`);
    }
  }

  private getQdrantLogicalOp(op: string): string {
    switch (op) {
      case '$and':
        return 'must';
      case '$or':
        return 'should';
      case '$not':
        return 'must_not';
      default:
        throw new Error(`Unsupported logical operator: ${op}`);
    }
  }

  private translateOperatorValue(operator: string, value: any): any {
    const normalizedValue = this.normalizeComparisonValue(value);

    switch (operator) {
      case '$eq':
        // Handle null comparison: use is_null instead of match
        if (value === null) {
          return { _specialNull: true };
        }
        return { value: normalizedValue };
      case '$ne':
        // Handle null comparison: for "not null", we need is_null wrapped in must_not
        if (value === null) {
          return { _specialNotNull: true };
        }
        // For $ne with non-null values, we need to use must_not with match
        return { _specialNe: normalizedValue };
      case '$gt':
        return { range: { gt: normalizedValue } };
      case '$gte':
        return { range: { gte: normalizedValue } };
      case '$lt':
        return { range: { lt: normalizedValue } };
      case '$lte':
        return { range: { lte: normalizedValue } };
      case '$in':
        return { any: this.normalizeArrayValues(value) };
      case '$nin':
        // Similar to $ne, $nin should use must_not
        return { _specialNin: this.normalizeArrayValues(value) };
      case '$regex':
        return { text: value };
      case '$all':
        // For $all operator, all values must be present in the array
        // Qdrant doesn't have native $all, but we can use must with multiple match conditions
        return { _specialAll: this.normalizeArrayValues(value) };
      case '$exists':
        // $exists: true means field must not be null/empty
        // $exists: false means field must be null or empty
        return value ? { _specialExists: true } : { _specialNotExists: true };
      case '$not':
        // $not wraps another operator
        return { _specialNot: value };
      default:
        throw new Error(`Unsupported operator: ${operator}`);
    }
  }

  private translateGeoFilter(type: string, value: any): any {
    switch (type) {
      case 'box':
        return {
          geo_bounding_box: {
            top_left: value.top_left,
            bottom_right: value.bottom_right,
          },
        };
      case 'radius':
        return {
          geo_radius: {
            center: value.center,
            radius: value.radius,
          },
        };
      case 'polygon':
        return {
          geo_polygon: {
            exterior: value.exterior,
            interiors: value.interiors,
          },
        };
      default:
        throw new Error(`Unsupported geo filter type: ${type}`);
    }
  }

  private normalizeDatetimeRange(value: any): any {
    const range: Record<string, string> = {};
    for (const [op, val] of Object.entries(value)) {
      if (val instanceof Date) {
        range[op] = val.toISOString();
      } else if (typeof val === 'string') {
        // Assume string is already in proper format
        range[op] = val;
      }
    }
    return range;
  }
}

/** Whether a translated filter has no effective conditions, so Qdrant would apply it to every point. */
export function matchesEveryPoint(filter: any): boolean {
  return Object.entries(filter ?? {}).every(([clause, conditions]) => {
    if (!Array.isArray(conditions)) return false;
    if (clause === 'must') return conditions.every(matchesEveryPoint);
    if (clause === 'should') return conditions.length === 0 || conditions.some(matchesEveryPoint);
    return clause === 'must_not' && conditions.length === 0;
  });
}
