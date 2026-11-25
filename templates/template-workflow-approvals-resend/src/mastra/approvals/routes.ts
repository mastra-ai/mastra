import { registerApiRoute } from '@mastra/core/server';
import { z } from 'zod';
import type { ApprovalForms } from './forms.ts';
import { approvalPage, submissionUnconfirmed } from './page.ts';
import type { ApprovalRepository } from './repository.ts';
import type { ApprovalService, LinkResult } from './service.ts';
import { APPROVAL_SUBMISSION_CONTENT_TYPE } from './submission.ts';
import { claimsSchema } from './tokens.ts';

const path = '/approvals/:requestId/:action';
const tokenSchema = z.string().max(16384);
const linkSchema = claimsSchema.pick({ requestId: true, action: true }).extend({ token: tokenSchema });
const submissionSchema = z.strictObject({ token: tokenSchema, proof: z.string().max(1024) });
const INVALID = 'This approval link is invalid.';
const FORBIDDEN = 'This approval submission could not be verified.';
const REOPEN = `${FORBIDDEN} Reopen the original email link and confirm again.`;
const RECOVERY = 'A decision was already recorded, and workflow resumption is pending recovery.';
const BODY_READ_TIMEOUT_MS = 5_000;
type Result = { status: 200 | 202 | 400 | 403 | 409 | 410 | 503; message: string };
interface RouteServices {
  service: ApprovalService;
  repository: ApprovalRepository;
  forms: ApprovalForms;
}
function html(result: Result): Response {
  return approvalPage(result.message, undefined, result.status);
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
async function resultFor(result: LinkResult, services: RouteServices, id: string): Promise<Result> {
  if (result.status === 'invalid' || result.status === 'pending') return { status: 400, message: INVALID };
  if (result.status === 'forbidden') return { status: 403, message: FORBIDDEN };
  if (result.status === 'expired') return { status: 410, message: 'This approval request has expired.' };
  if (result.status === 'revoked') return { status: 410, message: 'This approval request is no longer available.' };
  if (result.status === 'resolved') {
    // The decision is already known. Only the recovery detail depends on this read.
    const dispatch = await services.repository.dispatch(id).catch(() => null);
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
  let timedOut = false;
  const chunks: Uint8Array[] = [];
  // Cancel the pending read without waiting for the underlying stream to finish cancellation.
  const cancel = () => void reader.cancel().catch(() => {});
  const deadline = setTimeout(() => {
    timedOut = true;
    cancel();
  }, BODY_READ_TIMEOUT_MS);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) throw new Error('Body read timed out');
      if (done) break;
      size += value.byteLength;
      if (size > 20_000) {
        cancel();
        throw new Error('Oversized body');
      }
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    clearTimeout(deadline);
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
          const parsed = linkSchema.safeParse({
            requestId: c.req.param('requestId'),
            action: c.req.param('action'),
            token: tokens[0],
          });
          if (!parsed.success) return html({ status: 400, message: INVALID });
          const link = parsed.data;
          const current = services();
          const result = await current.service.inspect(link, c.req.raw);
          if (result.status !== 'pending') return html(await resultFor(result, current, link.requestId));
          const confirm = result.request.proposal.policy.mode === 'confirmation';
          return approvalPage(
            confirm
              ? `Confirm that you want to ${link.action} this request. No decision has been recorded.`
              : 'Processing your decision…',
            { ...link, confirm, proof: current.forms.mint(link, result.reviewerBinding) },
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
          return json({ status: 503, message: submissionUnconfirmed });
        }
        const request = c.req.raw;
        if (
          request.headers.get('origin') !== current.forms.origin ||
          request.headers.get('content-type')?.toLowerCase() !== APPROVAL_SUBMISSION_CONTENT_TYPE ||
          (request.headers.has('sec-fetch-site') && request.headers.get('sec-fetch-site') !== 'same-origin')
        )
          return json({ status: 403, message: REOPEN });
        let submission: z.infer<typeof submissionSchema>;
        try {
          submission = submissionSchema.parse(await body(request));
        } catch {
          return json({ status: 403, message: REOPEN });
        }
        const parsed = linkSchema.safeParse({
          requestId: c.req.param('requestId'),
          action: c.req.param('action'),
          token: submission.token,
        });
        if (!parsed.success) return json({ status: 400, message: INVALID });
        const link = parsed.data;
        try {
          const result = await current.service.decide(link, { request, proof: submission.proof });
          if (result.status === 'forbidden') return json({ status: 403, message: REOPEN });
          return json(await resultFor(result, current, link.requestId));
        } catch {
          return json({ status: 503, message: submissionUnconfirmed });
        }
      },
    }),
  ];
}
