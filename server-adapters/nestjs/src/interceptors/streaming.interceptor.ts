import type { MCPHttpTransportResult, MCPSseTransportResult } from '@mastra/server/handlers/mcp';
import {
  applyMcpRequestAuth,
  cancelReaderOnResponseClose,
  redactStreamChunk,
  serializeStreamChunk,
  writeWithBackpressure,
} from '@mastra/server/server-adapter';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Observable } from 'rxjs';
import { from, of, switchMap } from 'rxjs';

import { MASTRA_OPTIONS } from '../constants';
import type { MastraModuleOptions } from '../mastra.module';
import type { RouteHandlerResult } from '../services/route-handler.service';
import { ShutdownService } from '../services/shutdown.service';

/**
 * Interceptor that handles streaming responses and MCP transports.
 * Converts ReadableStream results to chunked HTTP responses.
 */
@Injectable()
export class StreamingInterceptor implements NestInterceptor {
  private readonly logger = new Logger(StreamingInterceptor.name);
  private readonly normalizedPrefix: string;
  private readonly heartbeatMs: number | null;

  constructor(
    @Inject(MASTRA_OPTIONS) private readonly options: MastraModuleOptions,
    @Inject(ShutdownService) private readonly shutdownService: ShutdownService,
  ) {
    // Normalize prefix once at construction time
    // Ensure it has leading slash but no trailing slash
    let prefix = options.prefix || '';
    if (prefix && !prefix.startsWith('/')) {
      prefix = '/' + prefix;
    }
    if (prefix.endsWith('/')) {
      prefix = prefix.slice(0, -1);
    }
    this.normalizedPrefix = prefix;

    const configuredHeartbeat = this.options.streamOptions?.heartbeatMs;
    if (configuredHeartbeat === undefined || configuredHeartbeat === null) {
      this.heartbeatMs = null;
    } else if (configuredHeartbeat <= 0) {
      this.heartbeatMs = null;
    } else {
      this.heartbeatMs = configuredHeartbeat;
    }
  }

  /** Module `mcpOptions` win; otherwise use `server.mcpOptions` from the Mastra config. */
  private resolveMcpOptions() {
    return this.options.mcpOptions ?? this.options.mastra.getServer()?.mcpOptions;
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      switchMap((result: RouteHandlerResult | unknown) => {
        const type = this.getResultType(result);
        const handlerResult = result as RouteHandlerResult;

        switch (type) {
          case 'stream':
            return from(this.handleStreaming(context, handlerResult));
          case 'datastream-response':
            return from(this.handleDatastream(context, handlerResult));
          case 'mcp-http':
            return from(this.handleMcpHttp(context, handlerResult));
          case 'mcp-sse':
            return from(this.handleMcpSse(context, handlerResult));
          case 'json':
            if (handlerResult.data === null) {
              return from(this.handleJsonNull(context));
            }
            return of(handlerResult.data);
          default:
            return of(result);
        }
      }),
    );
  }

  /**
   * Determine the response type of a handler result, or null if it's not
   * a recognized RouteHandlerResult.
   */
  private getResultType(result: unknown): RouteHandlerResult['responseType'] | null {
    if (result === null || typeof result !== 'object' || !('responseType' in result)) {
      return null;
    }

    const responseType = (result as RouteHandlerResult).responseType;

    // For stream results, verify the data is actually streamable
    if (responseType === 'stream' && 'data' in result) {
      const data = (result as RouteHandlerResult).data;
      const isStreamable =
        data !== null &&
        typeof data === 'object' &&
        ('fullStream' in data || typeof (data as any).getReader === 'function');
      return isStreamable ? 'stream' : null;
    }

    // For JSON results, verify data is present
    if (responseType === 'json') {
      return 'data' in result ? 'json' : null;
    }

    return responseType;
  }

  private async handleJsonNull(context: ExecutionContext): Promise<void> {
    const response = context.switchToHttp().getResponse<Response>();
    if (!response.headersSent) {
      response.type('application/json');
      response.send('null');
    }
  }

  /**
   * Handle streaming response - write chunks to response.
   */
  private async handleStreaming(context: ExecutionContext, result: RouteHandlerResult): Promise<void> {
    const response = context.switchToHttp().getResponse<Response>();
    const streamFormat = result.streamFormat || 'stream';
    const shouldRedact = this.options.streamOptions?.redact ?? true;
    const shouldHeartbeat = streamFormat === 'sse' && this.heartbeatMs !== null;

    // Set headers for streaming
    response.setHeader('Content-Type', streamFormat === 'sse' ? 'text/event-stream' : 'text/plain');
    response.setHeader('Cache-Control', 'no-cache');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('Transfer-Encoding', 'chunked');

    if (streamFormat === 'sse') {
      response.setHeader('X-Accel-Buffering', 'no');
    }

    if (streamFormat === 'sse' && result.sseFlushOnConnect) {
      response.write(': connected\n\n');
    }

    const data = result.data;
    const hasFullStream = data !== null && typeof data === 'object' && 'fullStream' in data;
    const stream = hasFullStream ? (data as { fullStream: ReadableStream }).fullStream : (data as ReadableStream);
    const reader = stream.getReader();
    const readerCancel = cancelReaderOnResponseClose(reader, response);
    const unregisterSse = streamFormat === 'sse' ? this.shutdownService.registerSseClient(response) : null;
    let heartbeatInterval: ReturnType<typeof setInterval> | null = null;

    if (shouldHeartbeat) {
      heartbeatInterval = setInterval(() => {
        if (!response.writableFinished) {
          response.write(':keep-alive\n\n');
        }
      }, this.heartbeatMs);
    }

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) {
          break;
        }

        if (value) {
          if (streamFormat === 'sse' && typeof value === 'string' && value.startsWith(':')) {
            await writeWithBackpressure(response, value);
            continue;
          }

          // Optionally redact sensitive data
          const outputValue = shouldRedact ? redactStreamChunk(value) : value;

          // A chunk that can't be serialized must not kill the stream — skip it and keep streaming
          const serialized = serializeStreamChunk(outputValue);
          if (!serialized.ok) {
            this.logger.error(
              `Failed to serialize stream chunk, skipping (path: ${response.req?.path}, type: ${(outputValue as { type?: string })?.type}, error: ${serialized.error.message})`,
            );
            continue;
          }

          if (streamFormat === 'sse') {
            await writeWithBackpressure(response, `data: ${serialized.json}\n\n`);
          } else {
            // Use record separator (\x1E) for stream format
            await writeWithBackpressure(response, serialized.json + '\x1E');
          }
        }
      }
    } catch (error) {
      // Log error but don't throw - stream may have been aborted by client
      if (!response.writableFinished) {
        this.logger.error('Stream error:', error);
      }
    } finally {
      readerCancel.dispose();
      if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
      }
      if (unregisterSse) {
        unregisterSse();
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore release errors
      }

      if (!response.writableFinished) {
        response.end();
      }
    }
  }

  /**
   * Handle datastream response (AI SDK Response).
   */
  private async handleDatastream(context: ExecutionContext, result: RouteHandlerResult): Promise<void> {
    const response = context.switchToHttp().getResponse<Response>();
    const fetchResponse = result.data as globalThis.Response;

    // Copy headers from the Response object
    fetchResponse.headers.forEach((value, key) => {
      response.setHeader(key, value);
    });

    response.status(fetchResponse.status);

    if (fetchResponse.body) {
      const reader = fetchResponse.body.getReader();
      const readerCancel = cancelReaderOnResponseClose(reader, response);

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          await writeWithBackpressure(response, value);
        }
      } finally {
        readerCancel.dispose();
        response.end();
      }
    } else {
      response.end();
    }
  }

  /**
   * Handle MCP HTTP transport response.
   */
  private async handleMcpHttp(context: ExecutionContext, result: RouteHandlerResult): Promise<void> {
    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();

    const { server, httpPath, mcpOptions: routeMcpOptions } = result.data as MCPHttpTransportResult;

    try {
      // Merge module-level mcpOptions with route-specific options (route takes precedence)
      const { setRequestAuth, ...options } = { ...this.resolveMcpOptions(), ...routeMcpOptions };
      const requestUrl = (request as Request & { originalUrl?: string }).originalUrl ?? request.url;
      await applyMcpRequestAuth({
        req: request,
        requestContext: result.requestContext,
        setRequestAuth,
      });

      await server.startHTTP({
        url: new URL(requestUrl, `http://${request.headers.host}`),
        httpPath: `${this.normalizedPrefix}${httpPath}`,
        req: request,
        res: response,
        options: Object.keys(options).length > 0 ? options : undefined,
      });
      // Response handled by startHTTP. Keep the interceptor alive until the response finishes.
      await new Promise<void>(resolve => {
        // A client that already disconnected has fired 'close', so it will not fire again.
        if (response.writableFinished || response.destroyed) {
          resolve();
          return;
        }
        response.once('finish', resolve);
        response.once('close', resolve);
      });
    } catch (error) {
      this.logger.error('MCP HTTP transport error:', error);
      if (!response.headersSent) {
        response.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  }

  /**
   * Handle MCP SSE transport response.
   */
  private async handleMcpSse(context: ExecutionContext, result: RouteHandlerResult): Promise<void> {
    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();

    const { server, ssePath, messagePath } = result.data as MCPSseTransportResult;

    try {
      const requestUrl = (request as Request & { originalUrl?: string }).originalUrl ?? request.url;
      await applyMcpRequestAuth({
        req: request,
        requestContext: result.requestContext,
        setRequestAuth: this.resolveMcpOptions()?.setRequestAuth,
      });

      await server.startSSE({
        url: new URL(requestUrl, `http://${request.headers.host}`),
        ssePath: `${this.normalizedPrefix}${ssePath}`,
        messagePath: `${this.normalizedPrefix}${messagePath}`,
        req: request,
        res: response,
      });
      // Response handled by startSSE
      await new Promise<void>(resolve => {
        // A client that already disconnected has fired 'close', so it will not fire again.
        if (response.writableFinished || response.destroyed) {
          resolve();
          return;
        }
        response.once('close', resolve);
      });
    } catch (error) {
      this.logger.error('MCP SSE transport error:', error);
      if (!response.headersSent) {
        response.status(500).json({ error: 'Error handling MCP SSE request' });
      }
    }
  }
}
