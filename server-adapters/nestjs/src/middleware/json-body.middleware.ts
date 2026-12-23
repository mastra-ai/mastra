import { resolveRouteBodyParseError } from '@mastra/server/server-adapter';
import { Inject, Injectable } from '@nestjs/common';
import type { NestMiddleware } from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';
import express from 'express';

import { MASTRA_OPTIONS } from '../constants';
import type { MastraModuleOptions } from '../mastra.module';
import { RouteHandlerService } from '../services/route-handler.service';
import { DEFAULT_MAX_BODY_SIZE } from '../utils/constants';
import { getMastraRoutePath } from '../utils/route-path';

/**
 * Middleware that parses JSON request bodies.
 * Uses express.json() with size limits from configuration.
 *
 * This middleware is essential for JSON request bodies to work properly.
 * NestJS does not automatically parse JSON bodies unless body-parser is configured.
 */
@Injectable()
export class JsonBodyMiddleware implements NestMiddleware {
  private readonly jsonParser: ReturnType<typeof express.json>;

  constructor(
    @Inject(MASTRA_OPTIONS) private readonly options: MastraModuleOptions,
    @Inject(RouteHandlerService) private readonly routeHandler: RouteHandlerService,
  ) {
    const maxSize = options.bodyLimitOptions?.maxSize ?? DEFAULT_MAX_BODY_SIZE;

    this.jsonParser = express.json({
      limit: maxSize,
      strict: false,
      // Only parse JSON content types
      type: ['application/json', 'application/*+json'],
      // Record how many bytes were read so route-level maxBodySize can reject padded
      // chunked bodies that shrink after JSON.parse / JSON.stringify. Store only the
      // count: keeping the buffer would hold the whole body for the life of the request.
      verify: (req, _res, buf) => {
        (req as Request & { mastraRawBodySize?: number }).mastraRawBodySize = buf.length;
      },
    });
  }

  use(req: Request, res: Response, next: NextFunction): void {
    // Skip if body is already parsed (e.g., by another middleware)
    if (req.body !== undefined) {
      next();
      return;
    }

    // Skip multipart requests - they're handled separately by route handlers
    const contentType = req.headers['content-type'] || '';
    if (contentType.includes('multipart/form-data')) {
      next();
      return;
    }

    this.jsonParser(req, res, (error?: any) => {
      if (error?.type === 'entity.parse.failed') {
        const routePath = getMastraRoutePath(req.originalUrl.split('?')[0]!, this.options.prefix);
        const route = routePath ? this.routeHandler.matchRoute(req.method.toUpperCase(), routePath)?.route : undefined;
        if (route?.onBodyParseError) {
          const { status, body } = resolveRouteBodyParseError(route, error);
          res.status(status).json(body);
          return;
        }
      }
      next(error);
    });
  }
}
