import { FileService } from '@mastra/deployer/build';
import { Bundler } from '@mastra/deployer/bundler';
import { shouldSkipDotenvLoading } from '../utils.js';

export function getWorkerEntry(): string {
  return `
    import { timingSafeEqual } from 'node:crypto';
    import { createServer } from 'node:http';
    import { mastra } from '#mastra';
    import { handleShutdownSignals } from '#server/shutdown';

    const workerConfigToken = process.env.MASTRA_WORKER_CONFIG_TOKEN;
    let status = 'starting';

    const isWorkerConfigRequestAuthorized = request => {
      const authorization = request.headers.authorization;
      if (!workerConfigToken || !authorization?.startsWith('Bearer ')) return false;
      const providedToken = Buffer.from(authorization.slice('Bearer '.length));
      const expectedToken = Buffer.from(workerConfigToken);
      return providedToken.length === expectedToken.length && timingSafeEqual(providedToken, expectedToken);
    };

    const healthServer = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');

      if (request.url === '/config') {
        if (!isWorkerConfigRequestAuthorized(request)) {
          response.statusCode = 401;
          response.end(JSON.stringify({ status: 'unauthorized' }));
          return;
        }
        response.statusCode = 200;
        response.end(JSON.stringify(mastra.getWorkerConfig()));
        return;
      }

      if (request.url !== '/health') {
        response.statusCode = 404;
        response.end(JSON.stringify({ status: 'not_found' }));
        return;
      }

      response.statusCode = status === 'ready' ? 200 : 503;
      response.end(JSON.stringify({ status }));
    });

    // Registered before the workers start, so a signal during startup also shuts down cleanly.
    handleShutdownSignals(mastra, {
      name: 'Mastra worker',
      beforeShutdown: () => {
        // The health server stays open until the process exits, so probes get a 503 while runs drain.
        status = 'stopping';
        console.log('[mastra] Shutting down workers...');
      },
    });

    const port = Number.parseInt(process.env.PORT ?? '4111', 10);
    await new Promise((resolve, reject) => {
      const onError = error => reject(error);
      healthServer.once('error', onError);
      healthServer.listen(port, '0.0.0.0', () => {
        healthServer.off('error', onError);
        resolve();
      });
    });

    try {
      await mastra.startWorkers();
      if (status === 'starting') {
        status = 'ready';
        console.log('[mastra] Workers started');
      }
    } catch (error) {
      // A shutdown during startup closes storage and pubsub under startWorkers(), so its error is expected.
      if (status === 'starting') {
        healthServer.close();
        throw error;
      }
    }
    `;
}

export class WorkerBundler extends Bundler {
  constructor({ outputDir }: { outputDir?: string } = {}) {
    super('Worker');
    this.platform = process.versions?.bun ? 'neutral' : 'node';
    if (outputDir) {
      this.outputDir = outputDir;
    }
  }

  getEnvFiles(): Promise<string[]> {
    if (shouldSkipDotenvLoading()) {
      return Promise.resolve([]);
    }

    return Promise.resolve(new FileService().getExistingFiles(['.env', '.env.local', '.env.production']));
  }

  async bundle(
    entryFile: string,
    outputDirectory: string,
    { toolsPaths, projectRoot }: { toolsPaths: (string | string[])[]; projectRoot: string },
  ): Promise<void> {
    return this._bundle(this.getEntry(), entryFile, { outputDirectory, projectRoot }, toolsPaths);
  }

  protected getEntry(): string {
    return getWorkerEntry();
  }
}
