import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request, type Server, type IncomingHttpHeaders, type RequestListener } from 'node:http';
import {
  createServer as createHttpsServer,
  request as httpsRequest,
  type ServerOptions as TlsOptions,
} from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { run, isCelError } from '@bufbuild/cel';
import { MastraLogger } from '@mastra/core/logger';
import { createNodeServer } from '@mastra/deployer/server';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { parseHTML } from 'linkedom';
import { z } from 'zod';
import type { ApprovalRuntimeOptions } from '../../src/mastra/runtime.ts';
import type { ProposalProfile } from '../../src/mastra/workflows/proposals.ts';
import { until } from './workflow-runtime.ts';
import { REQUESTS, type ApprovalRequest } from '../../src/mastra/approvals/repository.ts';
import { APPROVAL_SUBMISSION_CONTENT_TYPE } from '../../src/mastra/approvals/submission.ts';
import { createApprovalRuntime } from '../../src/mastra/bootstrap.ts';
import { SIMULATION_WORKFLOW_ID, SIMULATION_APPROVAL_STEP_ID } from '../../src/mastra/workflows/simulation.ts';
import { notificationProvider } from './notification-provider.ts';

export const ORIGIN = 'https://approvals.example.test';
export const CANARY = 'SYNTHETIC_BEARER_CANARY_NEVER_LOG';
export const STEP = SIMULATION_APPROVAL_STEP_ID;
export const WORKFLOW = SIMULATION_WORKFLOW_ID;
export const CONTROL = '/api/workflows/simulation';

class CapturedLogger extends MastraLogger {
  readonly entries: unknown[] = [];
  debug(message: string, ...args: unknown[]) {
    this.entries.push({ level: 'debug', message, args });
  }
  info(message: string, ...args: unknown[]) {
    this.entries.push({ level: 'info', message, args });
  }
  warn(message: string, ...args: unknown[]) {
    this.entries.push({ level: 'warn', message, args });
  }
  error(message: string, ...args: unknown[]) {
    this.entries.push({ level: 'error', message, args });
  }
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
}
function address(server: Server, protocol = 'http') {
  const value = server.address();
  assert.ok(value && typeof value !== 'string');
  assert.equal(value.address, '127.0.0.1');
  return `${protocol}://127.0.0.1:${value.port}`;
}

// Validate the official custom-response body field rather than silently accepting an obsolete content field.
const policySchema = z.strictObject({
  on_http_request: z
    .array(
      z.strictObject({
        expressions: z.array(z.string()).min(1),
        actions: z
          .array(
            z.strictObject({
              type: z.literal('custom-response'),
              config: z.strictObject({
                status_code: z.number().int().min(100).max(599),
                body: z.string(),
                headers: z.record(z.string(), z.string()),
              }),
            }),
          )
          .min(1),
      }),
    )
    .min(1),
});

/** Unmodified packaged CEL runs at a real local forwarding boundary; TLS scheme is synthetic edge input. */
export async function gateway(upstream: () => string, stallDecisionResponse = false, tls?: TlsOptions) {
  const policy = policySchema.parse(
    JSON.parse(await readFile(new URL('../../config/ngrok-traffic-policy.json', import.meta.url), 'utf8')),
  );
  const forwarded: Array<{ method: string; path: string }> = [];
  const forward: RequestListener = async (incoming, outgoing) => {
    try {
      const rawPath = incoming.url!.split('?')[0];
      let path: string;
      try {
        path = decodeURIComponent(new URL(incoming.url!, ORIGIN).pathname);
      } catch {
        path = '\u0000';
      }
      const req = new Map<string, unknown>([
        ['method', incoming.method!],
        ['headers', new Map(Object.entries(incoming.headersDistinct))],
        [
          'url',
          new Map([
            ['scheme', String(incoming.headers['x-fixture-scheme'] ?? 'https')],
            ['raw_path', rawPath],
            ['path', path],
          ]),
        ],
      ]);
      for (const rule of policy.on_http_request) {
        const matches = rule.expressions.map(expression => {
          const result = run(expression, { req: req as never });
          if (isCelError(result) || typeof result !== 'boolean') throw new Error('Traffic Policy evaluation failed');
          return result;
        });
        if (matches.every(Boolean)) {
          const { config } = rule.actions[0];
          outgoing.writeHead(config.status_code, config.headers);
          outgoing.end(config.body);
          return;
        }
      }
      forwarded.push({ method: incoming.method!, path });
      const target = new URL(incoming.url!, upstream());
      const headers: IncomingHttpHeaders = { ...incoming.headers, host: target.host };
      delete headers['x-fixture-scheme'];
      const upstreamFailed = () => {
        if (outgoing.destroyed) return;
        if (outgoing.headersSent) {
          outgoing.destroy();
          return;
        }
        outgoing.writeHead(502);
        outgoing.end('Fixture upstream failed');
      };
      const proxy = request(target, { method: incoming.method, headers }, response => {
        response.once('error', upstreamFailed);
        outgoing.writeHead(response.statusCode!, response.headers);
        if (stallDecisionResponse && incoming.method === 'POST' && response.statusCode === 202) {
          outgoing.flushHeaders();
          response.resume();
          return;
        }
        response.pipe(outgoing);
      });
      proxy.once('error', upstreamFailed);
      outgoing.once('close', () => {
        if (!outgoing.writableFinished) proxy.destroy();
      });
      incoming.pipe(proxy);
    } catch {
      outgoing.writeHead(500);
      outgoing.end('Fixture policy failed');
    }
  };
  const server = tls ? createHttpsServer(tls, forward) : createServer(forward);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, base: address(server, tls ? 'https' : 'http'), forwarded, policy };
}

export function route(link: string) {
  const url = new URL(link);
  return url.pathname + url.search;
}
export function form(html: string): { token: string; proof: string } {
  const { document } = parseHTML(html);
  const script = document.querySelector('script')?.textContent;
  assert.ok(script);
  const match = /const body = (.+);/.exec(script);
  assert.ok(match);
  return JSON.parse(match[1]);
}

export async function httpFixture(
  t: TestContext,
  options: Pick<ApprovalRuntimeOptions, 'proposalProvider' | 'useCaseConfiguration' | 'resolveReviewerIdentity'> & {
    registerWorkflows?: (runtime: ReturnType<typeof createApprovalRuntime>) => void;
    stallDecisionResponse?: boolean;
    tls?: TlsOptions;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'approval-http-proof-'));
  const cleanups: Array<() => void | Promise<void>> = [() => rm(root, { recursive: true, force: true })];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Approval HTTP fixture cleanup failed');
  });
  const provider = await notificationProvider();
  cleanups.push(provider.close);
  const previousStudioPath = process.env.MASTRA_STUDIO_PATH;
  cleanups.push(() => {
    if (previousStudioPath === undefined) delete process.env.MASTRA_STUDIO_PATH;
    else process.env.MASTRA_STUDIO_PATH = previousStudioPath;
  });
  const logger = new CapturedLogger();
  const events: unknown[] = [];
  let now = 1_800_000_000_000;
  const storage = new LibSQLFactoryStorage({ id: 'mastra-storage', url: `file:${join(root, 'mastra.db')}` });
  cleanups.push(() => storage.close());
  const { registerWorkflows, stallDecisionResponse, tls, ...runtimeOptions } = options;
  let local: string;
  const ingress = await gateway(() => local, stallDecisionResponse, tls);
  const origin = tls ? ingress.base : ORIGIN;
  cleanups.push(() => close(ingress.server));
  const runtime = createApprovalRuntime({
    ...runtimeOptions,
    storage,
    configuration: () => ({
      origin,
      signingSecret: Buffer.alloc(32, 29),
      sender: 'Review Team <approvals@example.test>',
    }),
    email: provider.adapter(),
    now: () => now,
    intervalMs: 25,
    logger,
    log: event => events.push(event),
  });
  cleanups.push(() => runtime.mastra.shutdown());
  registerWorkflows?.(runtime);
  // Keep production composition and registered routes; choose a disposable socket and avoid process signal handlers.
  Object.assign(runtime.mastra.getServer()!, { port: 0, handleShutdownSignals: false });
  // The CLI packages the real Studio assets; deployer's standalone module intentionally does not.
  process.env.MASTRA_STUDIO_PATH = fileURLToPath(new URL('./studio', import.meta.resolve('mastra')));
  const server = await createNodeServer(runtime.mastra, { tools: {}, studio: true });
  cleanups.push(() => close(server as Server));
  if (!server.listening) await once(server, 'listening');
  await runtime.mastra.stopWorkers();
  local = address(server as Server);
  cleanups.push(() => runtime.mastra.stopWorkers());
  const approvals = runtime.getApprovals();
  const snapshot = async (runId: string, workflowName = WORKFLOW) => {
    const store = await runtime.mastra.getStorage()!.getStore('workflows');
    return store!.loadWorkflowSnapshot({ workflowName, runId });
  };
  const durable = async (approval: ApprovalRequest) => ({
    request: await approvals.repository.get(approval.id),
    notification: await approvals.repository.notification(approval.id),
    dispatch: await approvals.repository.dispatch(approval.id),
    outcome: await approvals.repository.outcome(approval.id),
    snapshot: await snapshot(approval.runId, approval.workflowId),
  });
  const finishDispatch = async (approval: ApprovalRequest, state: 'resumed' | 'canceled' = 'resumed') => {
    await until(
      async () => {
        await approvals.dispatch.reconcile();
        return approvals.repository.dispatch(approval.id);
      },
      row => row?.state === state,
    );
    await until(
      () => snapshot(approval.runId, approval.workflowId),
      value => value?.status === (state === 'resumed' ? 'success' : 'canceled'),
    );
  };
  const start = async (alias: string, inputData: unknown) => {
    const response = await fetch(local + '/api/workflows/' + alias + '/start-async', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputData }),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as { status: string; runId: string };
  };
  const deliveredApproval = async (result: { status: string; runId: string }) => {
    assert.equal(result.status, 'suspended');
    const approval = await storage.ops.findOne<ApprovalRequest>(REQUESTS, { runId: result.runId });
    assert.ok(approval);
    await approvals.coordinator.reconcile();
    assert.equal((await approvals.repository.get(approval.id))!.state, 'pending');
    assert.equal(
      (await approvals.repository.notification(approval.id))?.state,
      'accepted',
      'Provider did not accept the synthetic approval email',
    );
    const delivered = provider.requests
      .map(entry => JSON.parse(entry.body) as { html: string })
      .find(entry => entry.html.includes(approval.id));
    assert.ok(delivered, 'Reviewer did not receive the synthetic approval email');
    const { document } = parseHTML(delivered.html);
    const hrefs = [...document.querySelectorAll('a[href]')].map(anchor => anchor.getAttribute('href')!);
    const approve = hrefs.find(href => new URL(href).pathname === `/approvals/${approval.id}/approve`);
    const decline = hrefs.find(href => new URL(href).pathname === `/approvals/${approval.id}/decline`);
    assert.ok(approve && decline, 'Delivered email omitted an approval action');
    assert.equal(new URL(approve).origin, origin, 'Delivered approve link has an unexpected origin');
    assert.equal(new URL(decline).origin, origin, 'Delivered decline link has an unexpected origin');
    const links = { approve, decline };
    return { request: approval, links };
  };
  const pending = async (draftId = 'synthetic-draft') =>
    deliveredApproval(await start('simulation', { reviewerEmail: 'reviewer@example.test', draftId, revision: 2 }));
  const useCase = async (profile: ProposalProfile, request = 'Prepare the synthetic ' + profile) =>
    deliveredApproval(await start(profile, { request }));
  const get = (link: string, headers: Record<string, string> = {}) => fetch(ingress.base + route(link), { headers });
  const submit = (link: string, payload: unknown, headers: Record<string, string> = {}) =>
    fetch(ingress.base + new URL(link).pathname, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': APPROVAL_SUBMISSION_CONTENT_TYPE,
        'Sec-Fetch-Site': 'same-origin',
        ...headers,
      },
      body: JSON.stringify(payload),
    });
  const browser = async (link: string, sessionHeaders: Record<string, string> = {}) => {
    const response = await get(link, sessionHeaders);
    assert.equal(response.status, 200);
    const html = await response.text();
    const { document } = parseHTML(html);
    const script = document.querySelector('script');
    assert.ok(script);
    const nonce = script.getAttribute('nonce');
    assert.ok(nonce);
    assert.match(response.headers.get('content-security-policy')!, new RegExp(`script-src 'nonce-${nonce}'`));
    let current = new URL(link);
    const calls: Array<{ url: string; method: string; mode: string; credentials: string; payload: unknown }> = [];
    const responseStatuses: number[] = [];
    await runInNewContext(
      script.textContent!,
      {
        document,
        AbortSignal: stallDecisionResponse ? { timeout: () => AbortSignal.timeout(1_000) } : AbortSignal,
        location: {
          get pathname() {
            return current.pathname;
          },
        },
        history: {
          replaceState(_state: unknown, _unused: string, value: string) {
            current = new URL(value, current);
          },
        },
        fetch: async (target: string, init: RequestInit & { mode: string; credentials: string }) => {
          const destination = new URL(target, current);
          assert.equal(destination.origin, origin);
          calls.push({
            url: destination.href,
            method: init.method!,
            mode: init.mode,
            credentials: init.credentials,
            payload: JSON.parse(String(init.body)),
          });
          // DOM driver supplies the browser's Origin header; the actual request crosses both real HTTP listeners.
          const response = await fetch(ingress.base + destination.pathname, {
            ...init,
            headers: { ...init.headers, ...sessionHeaders, Origin: origin, 'Sec-Fetch-Site': 'same-origin' },
          });
          responseStatuses.push(response.status);
          return response;
        },
      },
      { timeout: 1_000 },
    );
    const click = async () => {
      const button = document.getElementById('confirm-decision');
      assert.ok(button, 'Confirmation page omitted its selected-action control');
      button.click();
      await until(
        async () => document.getElementById('status')!.textContent,
        value => !!value && !value.startsWith('Confirm that') && value !== 'Processing your decision…',
        stallDecisionResponse ? 3_000 : undefined,
      );
    };
    return {
      document,
      calls,
      responseStatuses,
      get current() {
        return current;
      },
      html,
      click,
    };
  };
  const assertSafeLogs = (...tokens: string[]) => {
    const logs = JSON.stringify({ logs: logger.entries, events }, (_key, value: unknown) =>
      value instanceof Error
        ? { ...value, name: value.name, message: value.message, stack: value.stack, cause: value.cause }
        : value,
    );
    for (const value of [CANARY, ...tokens])
      assert.equal(logs.includes(value), false, 'Application logs leaked a synthetic credential');
  };
  return {
    root,
    runtime,
    approvals,
    storage,
    provider,
    logger,
    events,
    local,
    ingress,
    pending,
    start,
    deliveredApproval,
    useCase,
    snapshot,
    durable,
    finishDispatch,
    get,
    submit,
    browser,
    assertSafeLogs,
    time: () => now,
    setTime: (value: number) => {
      now = value;
    },
  };
}

/** Preserve the exact raw request target, including dot segments that fetch would normalize before sending. */
export async function rawRequest(base: string, path: string, method = 'GET', headers: Record<string, string> = {}) {
  const url = new URL(base);
  const send = url.protocol === 'https:' ? httpsRequest : request;
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const outgoing = send(url, { path, method, headers, signal: AbortSignal.timeout(8_000) }, response => {
      let body = '';
      response.once('error', reject);
      response.on('data', chunk => {
        body += chunk;
      });
      response.on('end', () => resolve({ status: response.statusCode!, body }));
    });
    outgoing.on('error', reject);
    outgoing.end();
  });
}
