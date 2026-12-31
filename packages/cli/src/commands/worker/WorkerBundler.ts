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
    let workersReady = false;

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

      const status = mastra.__shuttingDown ? 'stopping' : workersReady ? 'ready' : 'starting';
      response.statusCode = status === 'ready' ? 200 : 503;
      response.end(JSON.stringify({ status }));
    });

    // Registered before the workers start, so a signal during startup also runs mastra.shutdown().
    // The health server stays open until the process exits, so probes get a 503 while runs drain.
    handleShutdownSignals(mastra, { name: 'Mastra worker' });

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
      if (!mastra.__shuttingDown) {
        workersReady = true;
        console.log('[mastra] Workers started');
      }
    } catch (error) {
      if (!mastra.__shuttingDown) {
        healthServer.close();
        throw error;
      }
      // Throwing here would end the process before mastra.shutdown() finishes.
      mastra.getLogger().error('Workers failed to start', { error });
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
