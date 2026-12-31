import { randomBytes } from 'node:crypto';
import type { LinkInput } from './service.ts';
import { APPROVAL_SUBMISSION_CONTENT_TYPE } from './submission.ts';

const uncertainty = 'We could not confirm whether your decision was recorded.';
const expiredLink = 'If the link has expired, contact the workflow operator to check the run and its approval record.';
export const submissionUnconfirmed =
  uncertainty + ' Open the original link in your email to check its status. ' + expiredLink;
const oneClickSubmissionUnconfirmed =
  uncertainty + ' Reopening the original link may submit your decision again. ' + expiredLink;
const SUBMISSION_TIMEOUT_MS = 15_000;

const styles = `
  :root {
    color-scheme: light dark;
    --background: #fafafa;
    --surface: #ffffff;
    --line: #e5e5e5;
    --ink: #171717;
    --muted: #525252;
    --primary: #171717;
    --on-primary: #ffffff;
    --accent: #4338ca;
    --accent-fill: #eef2ff;
    --accent-line: #c7d2fe;
    --positive: #166534;
    --positive-fill: #f0fdf4;
    --positive-line: #bbf7d0;
    --negative: #a12942;
    --negative-fill: #fff1f2;
    --negative-line: #fecdd3;
    --notice: #525252;
    --notice-fill: #f5f5f5;
    --shadow: 0 16px 48px #1717170a, 0 2px 8px #17171706;
  }

  @media (prefers-color-scheme: dark) {
    :root {
      --background: #0a0a0a;
      --surface: #141414;
      --line: #333333;
      --ink: #ededed;
      --muted: #a3a3a3;
      --primary: #ededed;
      --on-primary: #171717;
      --accent: #c7d2fe;
      --accent-fill: #202044;
      --accent-line: #42427a;
      --positive: #86efac;
      --positive-fill: #132a1c;
      --positive-line: #285038;
      --negative: #ffb4bc;
      --negative-fill: #30191e;
      --negative-line: #753b44;
      --notice: #d4d4d4;
      --notice-fill: #242424;
      --shadow: 0 16px 48px #0005;
    }
  }

  *, *::before, *::after { box-sizing: border-box; }

  body {
    min-height: 100vh;
    margin: 0;
    display: grid;
    place-items: center;
    padding: 24px 16px;
    background: var(--background);
    color: var(--ink);
    font: 15px/1.6 system-ui, sans-serif;
  }

  main {
    width: min(100%, 32rem);
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: 18px;
    box-shadow: var(--shadow);
  }

  .masthead {
    padding: 14px clamp(20px, 6vw, 32px);
    border-bottom: 1px solid var(--line);
    font-size: 13px;
    font-weight: 600;
  }

  .content {
    padding: clamp(22px, 6vw, 32px);
    overflow-wrap: anywhere;
  }

  .indicator {
    --tone: var(--notice);
    --fill: var(--notice-fill);
    --outline: var(--line);
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    margin-bottom: 18px;
    border: 1px solid var(--outline);
    border-radius: 12px;
    background: var(--fill);
    color: var(--tone);
    font-size: 21px;
    font-weight: 650;
    line-height: 1;
  }

  .indicator::before { content: '!'; }

  [data-state="waiting"] .indicator, [data-state="processing"] .indicator {
    --tone: var(--accent);
    --fill: var(--accent-fill);
    --outline: var(--accent-line);
  }

  [data-state="waiting"] .indicator::before { content: '→'; }
  [data-state="processing"] .indicator::before { content: '…'; }

  [data-state="approved"] .indicator {
    --tone: var(--positive);
    --fill: var(--positive-fill);
    --outline: var(--positive-line);
  }

  [data-state="approved"] .indicator::before { content: '✓'; }

  [data-state="declined"] .indicator {
    --tone: var(--negative);
    --fill: var(--negative-fill);
    --outline: var(--negative-line);
  }

  [data-state="declined"] .indicator::before { content: '×'; }

  h1 {
    margin: 0 0 8px;
    font-size: clamp(26px, 6vw, 34px);
    font-weight: 650;
    line-height: 1.15;
    letter-spacing: -0.04em;
  }

  p { color: var(--muted); margin: 0; }

  button {
    min-height: 44px;
    margin-top: 24px;
    padding: 9px 16px;
    border: 1px solid var(--primary);
    border-radius: 8px;
    background: var(--primary);
    color: var(--on-primary);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  button[data-action="decline"] {
    border-color: var(--negative-line);
    background: var(--negative-fill);
    color: var(--negative);
  }

  button:hover:enabled { filter: brightness(0.9); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
  button:disabled { opacity: 0.7; cursor: wait; }
  noscript p { margin-top: 16px; }
`;

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!,
  );
}

type Submission = {
  token: string;
  proof: string;
  action: LinkInput['action'];
  confirm: boolean;
};

export function approvalPage(message: string, submission?: Submission, status = 200): Response {
  const nonce = randomBytes(18).toString('base64url');
  const state = submission ? (submission.confirm ? 'waiting' : 'processing') : 'notice';
  const confirmation = submission?.confirm ? submission.action : undefined;
  const button = confirmation
    ? `<button id="confirm-decision" type="button" data-action="${confirmation}" hidden>${confirmation === 'approve' ? 'Confirm approval' : 'Confirm decline'}</button>`
    : '';
  const uncertaintyMessage = submission?.confirm ? submissionUnconfirmed : oneClickSubmissionUnconfirmed;
  const code = submission
    ? `<script nonce="${nonce}">
(async () => {
  const card = document.querySelector('main');
  const status = document.getElementById('status');
  const body = ${JSON.stringify({ token: submission.token, proof: submission.proof }).replace(/</g, '\\u003c')};
  const target = location.pathname;
  history.replaceState(null, '', target);
  const button = document.getElementById('confirm-decision');
  const submit = async () => {
    if (button) button.disabled = true;
    card.dataset.state = 'processing';
    status.textContent = 'Processing your decision…';
    try {
      const response = await fetch(target, {
        method: 'POST',
        mode: 'same-origin',
        credentials: 'same-origin',
        referrerPolicy: 'strict-origin',
        headers: { 'Content-Type': '${APPROVAL_SUBMISSION_CONTENT_TYPE}' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(${SUBMISSION_TIMEOUT_MS}),
      });
      const result = await response.json();
      if (typeof result.message !== 'string') throw new Error('Invalid approval response');
      card.dataset.state = response.status === 202 ? '${submission.action === 'approve' ? 'approved' : 'declined'}' : 'notice';
      status.textContent = result.message === ${JSON.stringify(submissionUnconfirmed)}
        ? ${JSON.stringify(uncertaintyMessage)}
        : result.message;
    } catch {
      card.dataset.state = 'notice';
      status.textContent = ${JSON.stringify(uncertaintyMessage)};
    } finally {
      if (button) button.hidden = true;
    }
  };
  if (button) {
    button.addEventListener('click', submit, { once: true });
    button.hidden = false;
  } else {
    await submit();
  }
})();
</script>`
    : '';
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Approval status</title>
  <style nonce="${nonce}">${styles}</style>
</head>
<body>
  <main data-state="${state}">
    <header class="masthead">Workflow approvals</header>
    <div class="content">
      <div class="indicator" aria-hidden="true"></div>
      <h1>Approval status</h1>
      <p id="status" role="status" aria-live="polite">${escapeHtml(message)}</p>
      ${button}
      ${submission ? '<noscript><p>JavaScript is required to submit this decision. No decision has been recorded by this page.</p></noscript>' : ''}
    </div>
  </main>
  ${code}
</body>
</html>`,
    {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}
