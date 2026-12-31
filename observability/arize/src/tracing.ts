import { SEMRESATTRS_PROJECT_NAME } from '@arizeai/openinference-semantic-conventions';
import type { FeedbackEvent } from '@mastra/core/observability';
import { OtelExporter } from '@mastra/otel-exporter';
import type { OtelExporterConfig } from '@mastra/otel-exporter';

import { OpenInferenceOTLPTraceExporter } from './openInferenceOTLPExporter.js';

const LOG_PREFIX = '[ArizeExporter]';

export const ARIZE_AX_ENDPOINT = 'https://otlp.arize.com/v1/traces';

export type ArizeExporterConfig = Omit<OtelExporterConfig, 'provider' | 'signals'> & {
  signals?: OtelExporterConfig['signals'] & {
    /** Send human annotations to Phoenix. Enabled by default for trace URLs configured through PHOENIX_* variables. */
    feedback?: boolean;
  };
  /**
   * Required if sending traces to Arize AX
   */
  spaceId?: string;
  /**
   * Required if sending traces to Arize AX, or to any other collector that
   * requires an Authorization header
   */
  apiKey?: string;
  /**
   * Collector endpoint destination for trace exports.
   * Required when sending traces to Phoenix, Phoenix Cloud, or other collectors.
   * Optional when sending traces to Arize AX.
   */
  endpoint?: string;
  /**
   * Optional project name to be added as a resource attribute using
   * OpenInference Semantic Conventions
   */
  projectName?: string;
  /**
   * Optional headers for OTLP requests and Phoenix annotations
   */
  headers?: Record<string, string>;
};

export class ArizeExporter extends OtelExporter {
  name = 'arize';
  readonly #phoenix?: { endpoint: URL; headers: Headers; timeout: number };

  constructor(config: ArizeExporterConfig = {}) {
    // Read configuration from config or environment variables
    // Priority: config > ARIZE_* env vars > PHOENIX_* env vars
    const spaceId = config.spaceId ?? process.env.ARIZE_SPACE_ID;
    const apiKey = config.apiKey ?? process.env.ARIZE_API_KEY ?? process.env.PHOENIX_API_KEY;
    const projectName = config.projectName ?? process.env.ARIZE_PROJECT_NAME ?? process.env.PHOENIX_PROJECT_NAME;

    // Determine endpoint: config > PHOENIX_COLLECTOR_ENDPOINT > PHOENIX_ENDPOINT > ARIZE_AX_ENDPOINT (if spaceId is set)
    const phoenixEndpoint = process.env.PHOENIX_COLLECTOR_ENDPOINT ?? process.env.PHOENIX_ENDPOINT;
    let endpoint = config.endpoint ?? phoenixEndpoint;

    const headers: Record<string, string> = {
      ...config.headers,
    };

    // Validate credentials based on mode
    let disabledReason: string | undefined;

    if (spaceId) {
      // Arize AX mode requires an API key
      if (!apiKey) {
        disabledReason =
          `${LOG_PREFIX} API key is required for Arize AX. ` +
          `Set ARIZE_API_KEY environment variable or pass apiKey in config.`;
      } else {
        // arize ax header configuration
        headers['space_id'] = spaceId;
        headers['api_key'] = apiKey;
        endpoint = endpoint || ARIZE_AX_ENDPOINT;
      }
    } else if (apiKey) {
      // standard otel header configuration
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    if (!disabledReason && !endpoint) {
      disabledReason =
        `${LOG_PREFIX} Endpoint is required in configuration. ` +
        `Set PHOENIX_COLLECTOR_ENDPOINT environment variable, or ARIZE_SPACE_ID for Arize AX, or pass endpoint in config.`;
    }

    // If disabled, create with minimal config and disable
    if (disabledReason) {
      super({
        ...config,
        provider: {
          custom: {
            endpoint: 'http://disabled',
            headers: {},
            protocol: 'http/protobuf',
          },
        },
      });
      this.setDisabled(disabledReason);
      return;
    }

    super({
      exporter: new OpenInferenceOTLPTraceExporter({
        url: endpoint!,
        headers,
      }),
      ...config,
      resourceAttributes: {
        ...(projectName ? { [SEMRESATTRS_PROJECT_NAME]: projectName } : {}),
        ...config.resourceAttributes,
      },
      provider: {
        custom: {
          endpoint: endpoint!,
          headers,
          protocol: 'http/protobuf',
        },
      } satisfies OtelExporterConfig['provider'],
    } satisfies OtelExporterConfig);

    // A generic OTLP endpoint also ends in /v1/traces, but may not accept Phoenix annotations.
    const usePhoenix =
      config.signals?.feedback ??
      (endpoint === phoenixEndpoint && !config.exporter && config.signals?.traces !== false);
    if (spaceId || !usePhoenix || !endpoint) return;

    const url = URL.parse(endpoint);
    if (!url || !/\/v1\/traces\/?$/.test(url.pathname)) {
      this.logger.warn(`${LOG_PREFIX} Phoenix feedback requires a trace endpoint ending in /v1/traces`);
      return;
    }
    const annotationHeaders = new Headers(headers);
    annotationHeaders.set('Content-Type', 'application/json');
    this.#phoenix = { endpoint: url, headers: annotationHeaders, timeout: config.timeout ?? 30_000 };
  }

  async onFeedbackEvent({ feedback }: FeedbackEvent): Promise<void> {
    if (!this.#phoenix || this.isDisabled) return;
    const { spanId, traceId, feedbackId, feedbackType, value, comment } = feedback;
    if (!spanId && !traceId) return;

    const { endpoint, headers, timeout } = this.#phoenix;
    const url = new URL(endpoint);
    url.pathname = url.pathname.replace(/traces\/?$/, spanId ? 'span_annotations' : 'trace_annotations');
    const annotation = {
      ...(spanId ? { span_id: spanId } : { trace_id: traceId }),
      name: feedbackType,
      annotator_kind: 'HUMAN',
      identifier: feedbackId,
      result: { ...(typeof value === 'number' ? { score: value } : { label: value }), explanation: comment },
    };

    // Phoenix queues annotations asynchronously, including ones that arrive before the OTLP batch.
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ data: [annotation] }),
      signal: AbortSignal.timeout(timeout),
      redirect: 'error',
    });
    await response.body?.cancel();
    if (!response.ok) {
      this.logger.warn(`${LOG_PREFIX} Phoenix rejected feedback`, { feedbackId, status: response.status });
    }
  }
}
