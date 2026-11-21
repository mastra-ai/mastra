import { randomBytes } from 'node:crypto';
import { registerApiRoute } from '@mastra/core/server';
import { z } from 'zod';
import type { ApprovalForms } from './forms.ts';
import type { ApprovalRepository } from './repository.ts';
import type { ApprovalService, LinkInput, LinkResult } from './service.ts';

const path = '/approvals/:requestId/:action';
const tokenSchema = z.string().max(16384);
const submissionSchema = z.strictObject({ token: tokenSchema, proof: z.string().max(1024) });
const INVALID = 'This approval link is invalid.';
const FORBIDDEN = 'This approval submission could not be verified.';
const REOPEN = `${FORBIDDEN} Reopen the original email link and confirm again.`;
const FAILED = 'Your decision could not be recorded. Reopen the link to check its status.';
const RECOVERY = 'Your decision was recorded, but workflow resumption is pending recovery.';
type Result = { status: 200 | 202 | 400 | 403 | 409 | 410 | 503; message: string };
interface RouteServices {
  service: ApprovalService;
  repository: ApprovalRepository;
  forms: ApprovalForms;
}
function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
  );
}
function page(
  message: string,
  script?: { token: string; proof: string },
  confirmation?: 'approve' | 'decline',
): Response {
  const nonce = randomBytes(18).toString('base64url');
  const code = script
    ? `<script nonce="${nonce}">
(async () => {
  const status = document.getElementById('status');
  const body = ${JSON.stringify(script).replace(/</g, '\\u003c')};
  const target = location.pathname;
  history.replaceState(null, '', target);
  const button = document.getElementById('confirm-decision');
  const submit = async () => {
    if (button) button.disabled = true;
    status.textContent = 'Processing your decision…';
    try {
      const response = await fetch(target, { method: 'POST', mode: 'same-origin', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const result = await response.json();
      status.textContent = typeof result.message === 'string' ? result.message : ${JSON.stringify(FAILED)};
    } catch { status.textContent = ${JSON.stringify(FAILED)}; }
  };
  ${confirmation ? "button.addEventListener('click', submit, { once: true });" : 'await submit();'}
})();
</script>`
    : '';
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Approval status</title></head><body><main><h1>Approval status</h1><p id="status" role="status" aria-live="polite">${escapeHtml(message)}</p>${confirmation ? `<button id="confirm-decision" type="button">${confirmation === 'approve' ? 'Confirm approval' : 'Confirm decline'}</button>` : ''}${script ? '<noscript>JavaScript is required to submit this decision. No decision has been recorded by this page.</noscript>' : ''}</main>${code}</body></html>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}
function html(result: Result): Response {
  const response = page(result.message);
  return new Response(response.body, { status: result.status, headers: response.headers });
}
function json(result: Result): Response {
  return Response.json(
    { message: result.message },
    {
      status: result.status,
      headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' },
    },
  );
}
function input(requestId: string, action: string, token: string): LinkInput | null {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(requestId) &&
    (action === 'approve' || action === 'decline')
    ? { requestId, action, token }
    : null;
}
async function resultFor(result: LinkResult, services: RouteServices, id: string): Promise<Result> {
  if (result.status === 'invalid' || result.status === 'pending') return { status: 400, message: INVALID };
  if (result.status === 'forbidden') return { status: 403, message: FORBIDDEN };
  if (result.status === 'expired') return { status: 410, message: 'This approval request has expired.' };
  if (result.status === 'revoked') return { status: 410, message: 'This approval request is no longer available.' };
  if (result.status === 'resolved') {
    const dispatch = await services.repository.dispatch(id);
    return {
      status: 409,
      message:
        dispatch?.state === 'retry_due' || dispatch?.state === 'attention_required'
          ? RECOVERY
          : 'This approval request has already been resolved.',
    };
  }
  return {
    status: 202,
    message:
      'decision' in result && result.decision === 'approved'
        ? 'Approval recorded. Workflow resumption was queued.'
        : 'Request declined. The workflow will not execute the protected action.',
  };
}
async function body(request: Request): Promise<unknown> {
  if (!request.body) throw new Error('Missing body');
  const reader = request.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 20_000) {
        await reader.cancel();
        throw new Error('Oversized body');
      }
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    reader.releaseLock();
  }
}

/** Only these handlers are exposed by the packaged public ingress policy. */
export function createApprovalRoutes(services: () => RouteServices) {
  return [
    registerApiRoute(path, {
      method: 'GET',
      requiresAuth: false,
      handler: async c => {
        try {
          const tokens = new URL(c.req.url).searchParams.getAll('token');
          if (tokens.length !== 1) return html({ status: 400, message: INVALID });
          const token = tokenSchema.safeParse(tokens[0]);
          if (!token.success) return html({ status: 400, message: INVALID });
          const link = input(c.req.param('requestId'), c.req.param('action'), token.data);
          if (!link) return html({ status: 400, message: INVALID });
          const current = services();
          const result = await current.service.inspect(link, c.req.raw);
          if (result.status !== 'pending') return html(await resultFor(result, current, link.requestId));
          const confirmation = result.request.proposal.policy.mode === 'confirmation' ? link.action : undefined;
          return page(
            confirmation
              ? `Confirm that you want to ${link.action} this request. No decision has been recorded.`
              : 'Processing your decision…',
            { token: link.token, proof: current.forms.mint(link, result.reviewerBinding) },
            confirmation,
          );
        } catch {
          return html({
            status: 503,
            message: 'Approval status is temporarily unavailable. Reopen the link to try again.',
          });
        }
      },
    }),
    registerApiRoute(path, {
      method: 'POST',
      requiresAuth: false,
      handler: async c => {
        let current: RouteServices;
        try {
          current = services();
        } catch {
          return json({ status: 503, message: FAILED });
        }
        const request = c.req.raw;
        if (
          request.headers.get('origin') !== current.forms.origin ||
          request.headers.get('content-type')?.toLowerCase() !== 'application/json' ||
          (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')
        )
          return json({ status: 403, message: REOPEN });
        let submission: z.infer<typeof submissionSchema>;
        try {
          submission = submissionSchema.parse(await body(request));
        } catch {
          return json({ status: 403, message: REOPEN });
        }
        const link = input(c.req.param('requestId'), c.req.param('action'), submission.token);
        if (!link) return json({ status: 400, message: INVALID });
        try {
          const result = await current.service.decide(link, { request, proof: submission.proof });
          if (result.status === 'forbidden') return json({ status: 403, message: REOPEN });
          return json(await resultFor(result, current, link.requestId));
        } catch {
          return json({ status: 503, message: FAILED });
        }
      },
    }),
  ];
}
