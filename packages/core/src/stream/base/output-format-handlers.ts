import { TransformStream } from 'node:stream/web';
import { isDeepEqualData, parsePartialJson } from '@internal/ai-sdk-v5';
import { isZodType, wrapSchemaWithNullTransform } from '@mastra/schema-compat';
import type { StructuredOutputOptions } from '../../agent/types';
import { ErrorCategory, ErrorDomain, MastraError } from '../../error';
import type { IMastraLogger } from '../../logger';
import type { ZodType, PublicSchema, StandardSchemaWithJSON } from '../../schema';
import { toStandardSchema, standardSchemaToJSONSchema } from '../../schema';
import type { ValidationResult } from '../aisdk/v5/compat';
import { ChunkFrom } from '../types';
import type { ChunkType, MastraFinishReason } from '../types';
import { getChunkProducedAt, stampChunkProducedAt } from './produced-at';
import { getTransformedSchema } from './schema';
import type { ZodLikePartialSchema } from './schema';

type StreamTransformerStructuredOutput<OUTPUT> = Omit<StructuredOutputOptions<OUTPUT>, 'schema'> & {
  schema: PublicSchema<OUTPUT>;
};

/**
 * Escapes unescaped newlines, carriage returns, and tabs within JSON string values.
 *
 * LLMs often output actual newline characters inside JSON strings instead of properly
 * escaped \n sequences, which breaks JSON parsing. This function fixes that by:
 * 1. Tracking whether we're inside a JSON string (after an unescaped quote)
 * 2. Replacing literal newlines/tabs with their escape sequences only inside strings
 * 3. Preserving already-escaped sequences like \\n
 *
 * @param text - Raw JSON text that may contain unescaped control characters in strings
 * @returns JSON text with control characters properly escaped inside string values
 */
export function escapeUnescapedControlCharsInJsonStrings(text: string): string {
  let result = '';
  let inString = false;
  let i = 0;

  while (i < text.length) {
    const char = text[i];

    // Check for escape sequences
    if (char === '\\' && i + 1 < text.length) {
      // This is an escape sequence - pass through both characters
      result += char + text[i + 1];
      i += 2;
      continue;
    }

    // Track string boundaries (unescaped quotes)
    if (char === '"') {
      inString = !inString;
      result += char;
      i++;
      continue;
    }

    // If inside a string, escape control characters
    if (inString) {
      if (char === '\n') {
        result += '\\n';
        i++;
        continue;
      }
      if (char === '\r') {
        result += '\\r';
        i++;
        continue;
      }
      if (char === '\t') {
        result += '\\t';
        i++;
        continue;
      }
    }

    result += char;
    i++;
  }

  return result;
}

function extractBalancedJsonObject(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return undefined;

  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let lastBalanced: string | undefined;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === '\\') {
      escaped = true;
      continue;
    }

    if (char === '"') {
      inString = !inString;
      continue;
    }

    if (inString) continue;

    if (char === '{') {
      if (depth === 0) start = i;
      depth++;
      continue;
    }

    if (char === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        lastBalanced = text.slice(start, i + 1);
      }
    }
  }

  return lastBalanced;
}

interface ProcessPartialChunkParams {
  /** Text accumulated from streaming so far */
  accumulatedText: string;
  /** Previously parsed object from last emission */
  previousObject: unknown;
  /** Previous processing result (handler-specific state) */
  previousResult?: unknown;
}

interface ProcessPartialChunkResult {
  /** Whether a new value should be emitted */
  shouldEmit: boolean;
  /** The value to emit if shouldEmit is true */
  emitValue?: unknown;
  /** New previous result state for next iteration */
  newPreviousResult?: unknown;
}

/**
 * The final text parsed into the value the schema validates, before validation. For arrays this is
 * the unwrapped `elements`, for enums the unwrapped `result`.
 */
type ParseFinalResult =
  | {
      success: true;
      /** The parsed value, before schema validation. */
      value: unknown;
      /** What a validation error reports as the failing value. */
      diagnosticValue: unknown;
    }
  | {
      success: false;
      error: Error;
    };

type ValidateAndTransformFinalResult<OUTPUT = undefined> =
  | {
      /** Whether validation succeeded */
      success: true;
      /**
       * The validated and transformed value if successful
       */
      value: OUTPUT;
    }
  | {
      /** Whether validation succeeded */
      success: false;
      /**
       * Error if validation failed
       */
      error: Error;
    };

/**
 * Base class for all output format handlers.
 * Each handler implements format-specific logic for processing partial chunks
 * and validating final results.
 */
abstract class BaseFormatHandler<OUTPUT = undefined> {
  abstract readonly type: 'object' | 'array' | 'enum';
  /**
   * The original user-provided schema (Zod, JSON Schema, or AI SDK Schema).
   */
  readonly schema: StandardSchemaWithJSON<OUTPUT> | undefined;
  /**
   * Validate partial chunks as they are streamed. @planned
   */
  readonly validatePartialChunks: boolean = false;
  readonly partialSchema?: ZodLikePartialSchema<OUTPUT> | undefined;

  constructor(schema?: StandardSchemaWithJSON<OUTPUT>, options: { validatePartialChunks?: boolean } = {}) {
    this.schema = schema;

    if (
      options.validatePartialChunks &&
      this.isZodSchema(schema) &&
      'partial' in schema &&
      typeof schema.partial === 'function'
    ) {
      this.partialSchema = schema.partial() as ZodLikePartialSchema<OUTPUT>;
      this.validatePartialChunks = true;
    }
  }

  /**
   * Checks if the original schema is a Zod schema with safeParse method.
   */
  protected isZodSchema(schema: unknown): schema is ZodType {
    return isZodType(schema);
  }

  /**
   * Validates a value against the schema using StandardSchemaWithJSON's validate method.
   */
  protected async validateValue(value: unknown, diagnosticValue: unknown = value): Promise<ValidationResult<OUTPUT>> {
    if (!this.schema) {
      return {
        success: true,
        value: value as OUTPUT,
      };
    }

    if (this.isZodSchema(this.schema)) {
      // Use Standard Schema for consistent error message format + safeParse for ZodError cause
      try {
        const ssResult = await this.schema['~standard'].validate(value);

        if (!ssResult.issues) {
          return {
            success: true,
            value: ssResult.value as OUTPUT,
          };
        }

        // Format error message from Standard Schema issues
        const errorMessages = ssResult.issues.map(e => `- ${e.path?.join('.') || 'root'}: ${e.message}`).join('\n');

        // Also use safeParse to get ZodError as cause (for backward compatibility with tests)
        const zodResult = this.schema.safeParse(value);
        const zodError = !zodResult.success ? zodResult.error : undefined;

        return {
          success: false,
          error: new MastraError(
            {
              domain: ErrorDomain.AGENT,
              category: ErrorCategory.SYSTEM,
              id: 'STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED',
              text: `Structured output validation failed: ${errorMessages}`,
              details: {
                value: typeof diagnosticValue === 'object' ? JSON.stringify(diagnosticValue) : String(diagnosticValue),
              },
            },
            zodError,
          ),
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error : new Error('Zod validation failed', { cause: error }),
        };
      }
    }

    // For non-Zod StandardSchemaWithJSON schemas (JSON Schema, AI SDK Schema, ArkType, etc.)
    // All schemas are wrapped via toStandardSchema() before reaching here,
    // so we can use ~standard.validate() uniformly.
    try {
      const ssResult = await this.schema['~standard'].validate(value);

      if (!ssResult.issues) {
        return {
          success: true,
          value: ssResult.value as OUTPUT,
        };
      }

      const errorMessages = ssResult.issues.map(e => `- ${e.path?.join('.') || 'root'}: ${e.message}`).join('\n');

      return {
        success: false,
        error: new MastraError({
          domain: ErrorDomain.AGENT,
          category: ErrorCategory.SYSTEM,
          id: 'STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED',
          text: `Structured output validation failed: ${errorMessages}`,
          details: {
            value: typeof diagnosticValue === 'object' ? JSON.stringify(diagnosticValue) : String(diagnosticValue),
          },
        }),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error : new Error('Validation failed', { cause: error }),
      };
    }
  }

  /**
   * Processes a partial chunk of accumulated text and determines if a new value should be emitted.
   * @param params - Processing parameters
   * @param params.accumulatedText - Text accumulated from streaming so far
   * @param params.previousObject - Previously parsed object from last emission
   * @param params.previousResult - Previous processing result (handler-specific state)
   * @returns Promise resolving to processing result with emission decision
   */
  abstract processPartialChunk(params: ProcessPartialChunkParams): Promise<ProcessPartialChunkResult>;

  /**
   * Parses the final text into the value the schema validates, without validating it.
   * @param finalRawValue - The text the model produced for the step
   */
  abstract parseFinal(finalRawValue: string): Promise<ParseFinalResult>;

  /**
   * Validates a value `parseFinal` produced, possibly in another process, against the schema.
   * Runs the schema's transforms, so call it once per value.
   * @param value - The parsed value
   * @param diagnosticValue - What a validation error reports as the failing value
   */
  validateParsed(value: unknown, diagnosticValue: unknown = value): Promise<ValidationResult<OUTPUT>> {
    return this.validateValue(value, diagnosticValue);
  }

  /**
   * Validates and transforms the final parsed value when streaming completes.
   * @param finalRawValue - The text the model produced for the step
   * @returns Promise resolving to validation result
   */
  async validateAndTransformFinal(finalRawValue: string): Promise<ValidateAndTransformFinalResult<OUTPUT>> {
    const parsed = await this.parseFinal(finalRawValue);
    if (!parsed.success) return parsed;
    return this.validateParsed(parsed.value, parsed.diagnosticValue);
  }

  /**
   * Preprocesses accumulated text to handle LLMs that wrap JSON in code blocks
   * and fix common JSON formatting issues like unescaped newlines in strings.
   * Extracts content from the first complete valid ```json...``` code block or removes opening ```json prefix if no complete code block is found (streaming chunks).
   * @param accumulatedText - Raw accumulated text from streaming
   * @returns Processed text ready for JSON parsing
   */
  protected preprocessText(accumulatedText: string): string {
    let processedText = accumulatedText;

    // Some LLMs (e.g., LMStudio with jsonPromptInjection) wrap JSON in special tokens
    // Format: '<|channel|>final <|constrain|>JSON<|message|>{"key":"value"}'
    if (processedText.includes('<|message|>')) {
      const match = processedText.match(/<\|message\|>([\s\S]+)$/);
      if (match && match[1]) {
        processedText = match[1];
      }
    }

    // Some LLMs wrap the entire JSON response in a ```json code block.
    // Only unwrap when the accumulated text itself starts with that fence so
    // embedded examples inside valid JSON string values are preserved.
    const trimmedStart = processedText.trimStart();
    if (/^```json\b/.test(trimmedStart)) {
      const match = trimmedStart.match(/^```json\s*\n?([\s\S]*?)\n?\s*```\s*$/);
      if (match && match[1]) {
        // Complete code block found - use content between tags
        processedText = match[1].trim();
      } else {
        // No complete code block yet - just remove the opening ```json prefix
        processedText = trimmedStart.replace(/^```json\s*\n?/, '');
      }
    }

    const extractedObject = extractBalancedJsonObject(processedText);
    if (extractedObject) {
      processedText = extractedObject;
    }

    // LLMs often output actual newlines/tabs inside JSON strings instead of
    // properly escaped \n sequences. Fix this before parsing.
    processedText = escapeUnescapedControlCharsInJsonStrings(processedText);

    return processedText;
  }
}

/**
 * Handles object format streaming. Emits parsed objects when they change during streaming.
 * This is the simplest format - objects are parsed and emitted directly without wrapping.
 */
class ObjectFormatHandler<OUTPUT = undefined> extends BaseFormatHandler<OUTPUT> {
  readonly type = 'object' as const;

  async processPartialChunk({
    accumulatedText,
    previousObject,
  }: ProcessPartialChunkParams): Promise<ProcessPartialChunkResult> {
    const processedAccumulatedText = this.preprocessText(accumulatedText);
    const { value: currentObjectJson, state } = await parsePartialJson(processedAccumulatedText);

    // TODO: test partial object chunk validation with schema.partial()
    if (this.validatePartialChunks && this.partialSchema) {
      const result = this.partialSchema?.safeParse(currentObjectJson);
      if (result.success && result.data && result.data !== undefined && !isDeepEqualData(previousObject, result.data)) {
        return {
          shouldEmit: true,
          emitValue: result.data,
          newPreviousResult: result.data,
        };
      }
      /**
       * TODO: emit error chunk if partial validation fails?
       * maybe we need to either not emit the object chunk,
       * emit our error chunk, or wait until final parse to emit the error chunk?
       */
      return { shouldEmit: false };
    }

    if (
      currentObjectJson !== undefined &&
      currentObjectJson !== null &&
      typeof currentObjectJson === 'object' &&
      !isDeepEqualData(previousObject, currentObjectJson) // avoid emitting duplicates
    ) {
      return {
        shouldEmit: ['successful-parse', 'repaired-parse'].includes(state),
        emitValue: currentObjectJson,
        newPreviousResult: currentObjectJson,
      };
    }
    return { shouldEmit: false };
  }

  /**
   * Parses the final text as the object itself.
   * @param finalRawValue - The text the model produced for the step
   * @returns The parsed value; for text that does not parse, `undefined` with the text as diagnostic
   */
  async parseFinal(finalRawValue: string): Promise<ParseFinalResult> {
    if (!finalRawValue) {
      return {
        success: false,
        error: new Error('No object generated: could not parse the response.'),
      };
    }
    const rawValue = this.preprocessText(finalRawValue);
    const { value } = await parsePartialJson(rawValue);

    return { success: true, value, diagnosticValue: value === undefined ? rawValue : value };
  }
}

/**
 * Handles array format streaming. Arrays are wrapped in {elements: [...]} objects by the LLM
 * for better generation reliability. This handler unwraps them and filters incomplete elements.
 * Emits progressive array states as elements are completed.
 */
class ArrayFormatHandler<OUTPUT = undefined> extends BaseFormatHandler<OUTPUT> {
  readonly type = 'array' as const;
  /** Previously filtered array to track changes */
  private textPreviousFilteredArray: unknown[] = [];
  /** Whether we've emitted the initial empty array */
  private hasEmittedInitialArray = false;

  async processPartialChunk({
    accumulatedText,
    previousObject,
  }: ProcessPartialChunkParams): Promise<ProcessPartialChunkResult> {
    const processedAccumulatedText = this.preprocessText(accumulatedText);
    const { value: currentObjectJson, state: parseState } = await parsePartialJson(processedAccumulatedText);
    // TODO: parse/validate partial array elements, emit error chunk if validation fails
    // using this.partialSchema / this.validatePartialChunks
    if (currentObjectJson !== undefined && !isDeepEqualData(previousObject, currentObjectJson)) {
      // For arrays, extract and filter elements
      const rawElements =
        currentObjectJson &&
        typeof currentObjectJson === 'object' &&
        'elements' in currentObjectJson &&
        Array.isArray(currentObjectJson.elements)
          ? currentObjectJson.elements
          : [];
      const filteredElements: Partial<OUTPUT>[] = [];

      for (let i = 0; i < rawElements.length; i++) {
        const element = rawElements[i];

        if (i === rawElements.length - 1 && parseState !== 'successful-parse') {
          // The last element may still be streaming. Partial objects are emitted
          // once they have content; primitives (e.g. a truncated string or number)
          // are withheld until the parse completes.
          if (element && typeof element === 'object' && Object.keys(element).length > 0) {
            filteredElements.push(element as Partial<OUTPUT>);
          }
        } else if (element !== undefined) {
          // Non-last elements are complete: include them regardless of type
          filteredElements.push(element as Partial<OUTPUT>);
        }
      }

      // Emit initial empty array if this is the first time we see any JSON structure
      if (!this.hasEmittedInitialArray) {
        this.hasEmittedInitialArray = true;
        if (filteredElements.length === 0) {
          this.textPreviousFilteredArray = [];
          return {
            shouldEmit: true,
            emitValue: [] as unknown as Partial<OUTPUT>,
            newPreviousResult: currentObjectJson as Partial<OUTPUT>,
          };
        }
      }

      // Only emit if the filtered array has actually changed
      if (!isDeepEqualData(this.textPreviousFilteredArray, filteredElements)) {
        this.textPreviousFilteredArray = [...filteredElements];
        return {
          shouldEmit: true,
          emitValue: filteredElements as unknown as Partial<OUTPUT>,
          newPreviousResult: currentObjectJson as Partial<OUTPUT>,
        };
      }
    }

    return { shouldEmit: false };
  }

  /**
   * Parses the final text and unwraps the `{ elements: [...] }` wrapper the model answers with.
   * @param finalRawValue - The text the model produced for the step
   * @returns The elements, or the last array streamed when the text has no `elements`
   */
  async parseFinal(finalRawValue: string): Promise<ParseFinalResult> {
    if (!finalRawValue) {
      return {
        success: false,
        error: new Error('No object generated: could not parse the response.'),
      };
    }

    // Validate the elements from the final text rather than the streaming-filtered
    // array so nothing withheld during partial parsing is lost at the end.
    const { value } = await parsePartialJson(this.preprocessText(finalRawValue));
    const resultValue =
      value && typeof value === 'object' && 'elements' in value && Array.isArray(value.elements)
        ? value.elements
        : this.textPreviousFilteredArray;

    return { success: true, value: resultValue, diagnosticValue: resultValue };
  }
}

/**
 * Handles enum format streaming. Enums are wrapped in {result: ""} objects by the LLM
 * for better generation reliability. This handler unwraps them and provides partial matching.
 * Emits progressive enum states as they are completed.
 * Validates the final result against the user-provided schema.
 */
class EnumFormatHandler<OUTPUT = undefined> extends BaseFormatHandler<OUTPUT> {
  readonly type = 'enum' as const;
  /** Previously emitted enum result to avoid duplicate emissions */
  private textPreviousEnumResult?: string;

  /**
   * Finds the best matching enum value for a partial result string.
   * If multiple values match, returns the partial string. If only one matches, returns that value.
   * @param partialResult - Partial enum string from streaming
   * @returns Best matching enum value or undefined if no matches
   */
  private findBestEnumMatch(partialResult: string): string | undefined {
    if (!this.schema) {
      return undefined;
    }

    // Get enum values from the schema using StandardSchemaWithJSON's jsonSchema conversion
    const outputJsonSchema = standardSchemaToJSONSchema(this.schema);
    const enumValues = outputJsonSchema?.enum;

    if (!enumValues) {
      return undefined;
    }

    const possibleEnumValues = enumValues
      .filter((value: unknown): value is string => typeof value === 'string')
      .filter((enumValue: string) => enumValue.startsWith(partialResult));

    if (possibleEnumValues.length === 0) {
      return undefined;
    }

    // Emit the most specific result - if there's exactly one match, use it; otherwise use partial
    const firstMatch = possibleEnumValues[0];
    return possibleEnumValues.length === 1 && firstMatch !== undefined ? firstMatch : partialResult;
  }

  async processPartialChunk({
    accumulatedText,
    previousObject,
  }: ProcessPartialChunkParams): Promise<ProcessPartialChunkResult> {
    const processedAccumulatedText = this.preprocessText(accumulatedText);
    const { value: currentObjectJson } = await parsePartialJson(processedAccumulatedText);
    if (
      currentObjectJson !== undefined &&
      currentObjectJson !== null &&
      typeof currentObjectJson === 'object' &&
      !Array.isArray(currentObjectJson) &&
      'result' in currentObjectJson &&
      typeof currentObjectJson.result === 'string' &&
      !isDeepEqualData(previousObject, currentObjectJson)
    ) {
      const partialResult = currentObjectJson.result as string;
      const bestMatch = this.findBestEnumMatch(partialResult);

      // Only emit if we have valid partial matches and the result isn't empty
      if (partialResult.length > 0 && bestMatch && bestMatch !== this.textPreviousEnumResult) {
        this.textPreviousEnumResult = bestMatch;
        return {
          shouldEmit: true,
          emitValue: bestMatch,
          newPreviousResult: currentObjectJson,
        };
      }
    }

    return { shouldEmit: false };
  }

  /**
   * Parses the final text and unwraps the `{ result: "..." }` wrapper the model answers with.
   * @param rawFinalValue - The text the model produced for the step
   * @returns The enum string, or a failure when the text has no string `result`
   */
  async parseFinal(rawFinalValue: string): Promise<ParseFinalResult> {
    const processedValue = this.preprocessText(rawFinalValue);
    const { value } = await parsePartialJson(processedValue);
    if (!(typeof value === 'object' && value !== null && 'result' in value)) {
      return {
        success: false,
        error: new Error('Invalid enum format: expected object with result property'),
      };
    }
    const finalValue = value as { result: OUTPUT };

    // For enums, check the wrapped format and unwrap
    if (!finalValue || typeof finalValue !== 'object' || typeof finalValue.result !== 'string') {
      return {
        success: false,
        error: new Error('Invalid enum format: expected object with result property'),
      };
    }

    // Validate the unwrapped enum value
    return { success: true, value: finalValue.result, diagnosticValue: finalValue.result };
  }
}

/**
 * Factory function to create the appropriate output format handler based on schema.
 * Analyzes the transformed schema format and returns the corresponding handler instance.
 * @param schema - Original user-provided schema (e.g., Zod schema from agent.stream({output: z.object({})}))
 * @param transformedSchema - Wrapped/transformed schema used for LLM generation (arrays wrapped in {elements: []}, enums in {result: ""})
 * @returns Handler instance for the detected format type
 */
export function createOutputHandler<OUTPUT = undefined>({ schema }: { schema?: PublicSchema<OUTPUT> }) {
  // Direct transformer callers can pass any PublicSchema; normalize it before
  // selecting the format-specific handler.
  const normalizedSchema = schema ? toStandardSchema(schema) : undefined;

  const transformedSchema = getTransformedSchema(normalizedSchema);
  switch (transformedSchema?.outputFormat) {
    case 'array':
      return new ArrayFormatHandler(normalizedSchema);
    case 'enum':
      return new EnumFormatHandler(normalizedSchema);
    case 'object':
    default:
      return new ObjectFormatHandler(normalizedSchema);
  }
}

/**
 * Errors this transformer emits itself (validation, truncation, malformed enum), as opposed to
 * errors the provider streamed. They are enqueued before the model's `finish` chunk.
 */
const structuredOutputErrors = new WeakSet<object>();

export function isStructuredOutputError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && structuredOutputErrors.has(error);
}

/** Text chunks whose producer already built the structured output from them. */
const structuredOutputBuiltChunks = new WeakSet<object>();

/**
 * Marks a text chunk the producer already turned into `object`/`object-result` chunks, so the
 * object transformer does not accumulate it and build the object a second time. The stream
 * adapter sets it from the event; identity survives the reader's processor pass only for chunks
 * published marked processed, which pass through unchanged.
 */
export function markStructuredOutputBuilt(chunk: object): void {
  structuredOutputBuiltChunks.add(chunk);
}

/** Whether the producer already built the structured output from this text chunk. */
export function isStructuredOutputBuilt(chunk: unknown): boolean {
  return typeof chunk === 'object' && chunk !== null && structuredOutputBuiltChunks.has(chunk);
}

/**
 * The value another process parsed before validation (absent when the text did not parse), and
 * whether the model that answered sends `null` for omitted optional fields, so they validate as undefined.
 */
type ProducedObjectResultRaw = { value?: unknown; nullToUndefined?: boolean };

/** The parsed value before validation, for `object-result` chunks another process built. */
const producedObjectResults = new WeakMap<object, ProducedObjectResultRaw>();

/**
 * Records that another process built this `object-result` chunk, with the value it parsed before
 * validation. The object transformer then validates that value with its own live schema instead
 * of trusting the producer's `object`.
 */
export function markProducedObjectResult(chunk: object, raw: ProducedObjectResultRaw): void {
  producedObjectResults.set(chunk, raw);
}

/** `step-start` chunks of steps whose model answers omitted optional fields with `null`. */
const nullToUndefinedSteps = new WeakSet<object>();

/**
 * Marks a `step-start` chunk whose model sends `null` for the optional fields it omits (OpenAI strict
 * mode). The object transformer then validates those nulls as undefined for that step, like the
 * process that ran the step decided for it.
 */
export function markStructuredOutputNullToUndefined(chunk: object): void {
  nullToUndefinedSteps.add(chunk);
}

/**
 * Registers an error a producer in another process published as a structured-output failure.
 * The `WeakSet` identity is lost when the error crosses the pubsub, and the reader relies on it
 * to drop the failed step's pending tool calls.
 */
export function markStructuredOutputError(error: unknown): void {
  if (typeof error === 'object' && error !== null) structuredOutputErrors.add(error);
}

/**
 * Transforms raw text-delta chunks into structured object chunks for JSON mode streaming.
 *
 * For JSON response formats, this transformer:
 * - Accumulates text deltas and parses them as partial JSON
 * - Emits 'object' chunks when the parsed structure changes
 * - For arrays: filters incomplete elements and unwraps from {elements: [...]} wrapper
 * - For objects: emits the parsed object directly
 * - For enums: unwraps from {result: ""} wrapper and provides partial matching
 * - Always passes through original chunks for downstream processing
 */
export function createObjectStreamTransformer<OUTPUT = undefined>({
  structuredOutput,
  logger,
}: {
  structuredOutput?: StreamTransformerStructuredOutput<OUTPUT>;
  logger?: IMastraLogger;
}) {
  const accumulator = new StructuredOutputAccumulator<OUTPUT>({ structuredOutput, logger });

  return new TransformStream<ChunkType<OUTPUT>, ChunkType<OUTPUT>>({
    async transform(chunk, controller) {
      accumulator.observe(chunk);

      // A producer that built the object from this text publishes the object chunks itself. Without
      // its text the step finalizes nothing here, so object-result is not emitted twice.
      if (chunk.type === 'text-delta' && !isStructuredOutputBuilt(chunk)) {
        const objectChunk = await accumulator.appendText(chunk);
        if (objectChunk) controller.enqueue(objectChunk);
      }

      // An object-result another process built is validated again here with this reader's live
      // schema and errorStrategy. The producer may hold only the persisted JSON schema, and a
      // transformed value would not survive the pubsub, so the reader's transform runs on the raw value.
      if (chunk.type === 'object-result') {
        const raw = producedObjectResults.get(chunk);
        if (raw) {
          for (const resolved of await accumulator.revalidate(chunk, raw)) controller.enqueue(resolved);
          return;
        }
      }

      // Resolve structured output before finish: thread subscribers stop reading at that boundary.
      // Providers that omit finish are handled by the flush fallback below.
      if (chunk.type === 'finish') {
        for (const finalChunk of (await accumulator.finalize())?.chunks ?? []) controller.enqueue(finalChunk);
      }

      // Always pass through the original chunk for downstream processing
      controller.enqueue(chunk);
    },

    async flush(controller) {
      for (const finalChunk of (await accumulator.finalize())?.chunks ?? []) controller.enqueue(finalChunk);
    },
  });
}

/**
 * Gives a chunk the reader built in place of a logged one the logged chunk's run-log position and
 * production time. The replacement stands for the same log entry, so an observer that resumes at
 * its `index + 1` must not receive that entry again.
 */
function carryLogPosition<OUTPUT>(source: ChunkType<OUTPUT>, replacement: ChunkType<OUTPUT>): ChunkType<OUTPUT> {
  const carried = (
    source.index === undefined ? replacement : { ...replacement, index: source.index }
  ) as ChunkType<OUTPUT>;
  const producedAt = getChunkProducedAt(source);
  if (producedAt !== undefined) stampChunkProducedAt(carried, producedAt);
  return carried;
}

/** What finalizing one model step's structured output produced. */
export interface StructuredOutputFinalization<OUTPUT = undefined> {
  /**
   * Chunks to emit: an `object-result`, or an `error` under `errorStrategy: 'strict'`. Empty
   * under `warn`, which only logs.
   */
  chunks: ChunkType<OUTPUT>[];
  /** The parsed value before schema validation, when the text parsed. */
  raw?: { value: unknown };
  /** The validation or truncation error, when validation failed under `strict`. */
  error?: Error;
}

/**
 * Builds structured output from a step's text: partial `object` chunks while text streams, then
 * one `object-result` (or an error, per `errorStrategy`) when the step finishes.
 *
 * Shared by `createObjectStreamTransformer` and the durable LLM step, so both build the object
 * with one parser and one set of rules. One instance spans several model steps; each `step-start`
 * starts over, because only the terminal step's text is the structured answer.
 */
export class StructuredOutputAccumulator<OUTPUT = undefined> {
  readonly #handler: ReturnType<typeof createOutputHandler<OUTPUT>>;
  #nullConvertingHandler: ReturnType<typeof createOutputHandler<OUTPUT>> | undefined;
  #stepConvertsNulls = false;
  readonly #structuredOutput: StreamTransformerStructuredOutput<OUTPUT> | undefined;
  readonly #logger: IMastraLogger | undefined;
  #accumulatedText = '';
  #previousObject: unknown = undefined;
  #runId: string | undefined;
  #finalized = false;
  #finishReason: MastraFinishReason | undefined;
  #hasPendingToolCalls = false;

  /**
   * @param options.structuredOutput - The schema, `errorStrategy` and `fallbackValue` to build with
   * @param options.logger - Receives the `warn` strategy's message
   */
  constructor({
    structuredOutput,
    logger,
  }: {
    structuredOutput?: StreamTransformerStructuredOutput<OUTPUT>;
    logger?: IMastraLogger;
  }) {
    this.#structuredOutput = structuredOutput;
    this.#logger = logger;
    this.#handler = createOutputHandler<OUTPUT>({ schema: structuredOutput?.schema });
  }

  /**
   * Tracks what decides whether and how the step's text becomes the answer: the run id for the
   * chunks it emits, a new step, a pending client tool call and the model's finish reason.
   */
  observe(chunk: ChunkType<OUTPUT>): void {
    if (chunk.runId) this.#runId = chunk.runId;

    if (chunk.type === 'step-start') {
      this.reset();
      this.#stepConvertsNulls = nullToUndefinedSteps.has(chunk);
    }

    if (chunk.type === 'tool-call' && !chunk.payload?.providerExecuted) {
      this.#hasPendingToolCalls = true;
    }

    if (chunk.type === 'finish') this.#finishReason = chunk.payload.stepResult.reason;
  }

  /** Forgets the current step's text and outcome so the next step starts fresh. */
  reset(): void {
    this.#accumulatedText = '';
    this.#previousObject = undefined;
    this.#finalized = false;
    this.#finishReason = undefined;
    this.#hasPendingToolCalls = false;
  }

  /**
   * Adds a text delta to the step's text.
   * @returns The partial `object` chunk to emit when the parsed value changed
   */
  async appendText(chunk: Extract<ChunkType<OUTPUT>, { type: 'text-delta' }>): Promise<ChunkType<OUTPUT> | undefined> {
    if (typeof chunk.payload?.text !== 'string') return undefined;
    this.#accumulatedText += chunk.payload.text;

    const result = await this.#handlerFor(this.#stepConvertsNulls).processPartialChunk({
      accumulatedText: this.#accumulatedText,
      previousObject: this.#previousObject,
    });
    if (!result.shouldEmit) return undefined;

    this.#previousObject = result.newPreviousResult ?? this.#previousObject;
    return {
      from: chunk.from,
      runId: chunk.runId,
      type: 'object',
      object: result.emitValue as Partial<OUTPUT>, // TODO: handle partial runtime type validation of json chunks
    } as ChunkType<OUTPUT>;
  }

  /**
   * Validates the step's text once and applies `errorStrategy`.
   * @param finishReason - The model's finish reason; defaults to the one `observe` saw
   * @returns Undefined when the step yields no answer: no text, already finalized, an error
   * finish, or narration before a client tool call
   */
  async finalize(
    finishReason: MastraFinishReason | undefined = this.#finishReason,
  ): Promise<StructuredOutputFinalization<OUTPUT> | undefined> {
    if (!this.#accumulatedText.trim() || this.#finalized || finishReason === 'error') {
      return undefined;
    }

    // Text from a step that calls client-executed tools is narration before the tools run, not the
    // final answer. Truncated steps still fall through so the truncation is reported; an error finish
    // already surfaces its own error, so its narration must not become an object result.
    if (this.#hasPendingToolCalls && finishReason !== 'length' && finishReason !== 'content-filter') {
      return undefined;
    }
    this.#finalized = true;

    if (finishReason === 'length' || finishReason === 'content-filter') {
      const error = new MastraError({
        domain: ErrorDomain.AGENT,
        category: ErrorCategory.SYSTEM,
        id: 'STRUCTURED_OUTPUT_TRUNCATED',
        text: `Structured output was truncated because the model finished with reason "${finishReason}".`,
        details: {
          finishReason,
          value: this.#accumulatedText,
        },
      });
      return this.#settle({ success: false, error });
    }

    const handler = this.#handlerFor(this.#stepConvertsNulls);
    const parsed = await handler.parseFinal(this.#accumulatedText);
    if (!parsed.success) return this.#settle(parsed);
    // A copy taken before validation: a schema step that mutates its input (a preprocess) would
    // otherwise change the raw value a reader validates again, and apply twice there.
    const raw = { value: structuredClone(parsed.value) };
    return {
      ...this.#settle(await handler.validateParsed(parsed.value, parsed.diagnosticValue)),
      raw,
    };
  }

  /** The handler that validates with this instance's schema, turning optional fields' nulls into undefined first when asked. */
  #handlerFor(convertsNulls: boolean | undefined): ReturnType<typeof createOutputHandler<OUTPUT>> {
    if (!convertsNulls || !this.#structuredOutput?.schema) return this.#handler;
    return (this.#nullConvertingHandler ??= createOutputHandler<OUTPUT>({
      schema: wrapSchemaWithNullTransform(toStandardSchema(this.#structuredOutput.schema)) as PublicSchema<OUTPUT>,
    }));
  }

  /**
   * Resolves an `object-result` another process built, from the value it parsed before validation.
   * Validates that value with this instance's schema and applies this instance's `errorStrategy`.
   * @param chunk - The producer's `object-result`
   * @param raw - The producer's parsed value; without `value` the text did not parse, and only a
   * fallback result is possible. With `nullToUndefined`, the nulls of optional fields validate as undefined.
   * @returns The chunks to emit in place of the producer's
   */
  async revalidate(
    chunk: Extract<ChunkType<OUTPUT>, { type: 'object-result' }>,
    raw: ProducedObjectResultRaw,
  ): Promise<ChunkType<OUTPUT>[]> {
    if ('value' in raw) {
      // Validates a copy: on a pubsub that passes events by reference, every reader in the process
      // shares this raw value, and a mutating schema step must not change it for the next one.
      const { chunks } = this.#settle(
        await this.#handlerFor(raw.nullToUndefined).validateParsed(structuredClone(raw.value)),
      );
      return chunks.map(resolved => carryLogPosition(chunk, resolved));
    }
    // The producer's text never parsed (a truncated answer), so it published its fallback. Use this
    // reader's fallbackValue: the persisted one is dropped when it is not JSON-safe.
    if (chunk.metadata?.fallback && this.#structuredOutput?.errorStrategy === 'fallback') {
      return [carryLogPosition(chunk, { ...chunk, object: this.#structuredOutput.fallbackValue as OUTPUT })];
    }
    return [chunk];
  }

  /** Turns a validation result into the chunks `errorStrategy` asks for. */
  #settle(result: ValidateAndTransformFinalResult<OUTPUT>): StructuredOutputFinalization<OUTPUT> {
    const runId = this.#runId ?? '';
    if (result.success) {
      return { chunks: [{ from: ChunkFrom.AGENT, runId, type: 'object-result', object: result.value }] };
    }

    const { error } = result;
    if (this.#structuredOutput?.errorStrategy === 'warn') {
      this.#logger?.warn(error.message);
      return { chunks: [] };
    }
    if (this.#structuredOutput?.errorStrategy === 'fallback') {
      return {
        chunks: [
          {
            from: ChunkFrom.AGENT,
            runId,
            type: 'object-result',
            object: this.#structuredOutput.fallbackValue as OUTPUT,
            metadata: { fallback: true },
          },
        ],
      };
    }
    structuredOutputErrors.add(error);
    return { chunks: [{ from: ChunkFrom.AGENT, runId, type: 'error', payload: { error } }], error };
  }
}

/**
 * Transforms object chunks into JSON text chunks for streaming.
 *
 * This transformer:
 * - For arrays: emits opening bracket, new elements, and closing bracket
 * - For objects/no-schema: emits the object as JSON
 */
export function createJsonTextStreamTransformer<OUTPUT = undefined>(schema?: StandardSchemaWithJSON<OUTPUT>) {
  let emittedCount = 0;
  let latestArray: unknown[] = [];
  let hasStartedArray = false;
  const emitElements = (controller: TransformStreamDefaultController<string>, array: unknown[], end: number) => {
    for (; emittedCount < end; emittedCount++) {
      const elementJson = JSON.stringify(array[emittedCount]);
      controller.enqueue(emittedCount > 0 ? ',' + elementJson : elementJson);
    }
  };
  // The first array chunk is held back instead of being emitted immediately.
  // A single object chunk may already contain the complete array (coarse or
  // batched provider deltas), in which case it should be emitted as one closed
  // JSON string. But the same first chunk can also be the first slice of a
  // longer incremental sequence, so we can only decide once the next chunk
  // arrives or the stream ends. Emitting it closed too early produced invalid
  // JSON like a closed array followed by more elements (see #18758).
  let pendingFirstArrayChunk: unknown[] | undefined;
  const outputSchema = getTransformedSchema(schema);

  return new TransformStream<ChunkType<OUTPUT>, string>({
    transform(chunk, controller) {
      if (chunk.type !== 'object' || !chunk.object) {
        return;
      }

      if (outputSchema?.outputFormat === 'array' && Array.isArray(chunk.object)) {
        if (pendingFirstArrayChunk !== undefined) {
          // A second chunk arrived, so the buffered chunk was only the first
          // slice. Switch to incremental mode.
          controller.enqueue('[');
          hasStartedArray = true;
          pendingFirstArrayChunk = undefined;
        } else if (!hasStartedArray) {
          // First chunk -- buffer it and wait to see whether the stream ends here.
          pendingFirstArrayChunk = chunk.object;
          return;
        }

        latestArray = chunk.object;
        // The trailing element may still be partial: a later chunk can complete
        // it in place at the same index. Only emit elements followed by another
        // element; the rest are emitted on flush.
        emitElements(controller, chunk.object, chunk.object.length - 1);
      } else {
        // For non-array objects, just emit as JSON
        controller.enqueue(JSON.stringify(chunk.object));
      }
    },
    flush(controller) {
      if (outputSchema?.outputFormat !== 'array') {
        return;
      }
      if (pendingFirstArrayChunk !== undefined) {
        // The stream ended after a single array chunk: it was the complete
        // array, so emit it as one closed JSON string. An empty single chunk
        // still needs a well-formed '[]'.
        const firstChunk = pendingFirstArrayChunk;
        pendingFirstArrayChunk = undefined;
        controller.enqueue(firstChunk.length > 0 ? JSON.stringify(firstChunk) : '[]');
      } else if (hasStartedArray) {
        // Emit the held-back trailing element(s), then close the array.
        emitElements(controller, latestArray, latestArray.length);
        controller.enqueue(']');
      }
    },
  });
}
