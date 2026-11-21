import { createElement as h, type CSSProperties } from 'react';
import { render } from '@react-email/render';
import { Body, Button, Container, Head, Heading, Html, Preview, Section, Text } from 'react-email';

/** Explicit safe projection. Operation JSON is never passed to the email component. */
export interface ApprovalRequestEmailProps {
  title: string;
  description: string;
  proposedContent?: string;
  details?: { label: string; value: string }[];
  workflowName: string;
  expiresAt: number;
  approveUrl: string;
  declineUrl: string;
}

const font = '-apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif';
const background = '#f5f5f5';
const ink = '#171717';
const muted = '#525252';
const border = '#e5e5e5';

const theme = `
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  .email-background { background-color: ${background}; }
  @media (prefers-color-scheme: dark) {
    .email-background { background-color: #0a0a0a !important; }
    .email-card { background-color: #141414 !important; border-color: #333333 !important; }
    .email-ink { color: #ededed !important; }
    .email-muted { color: #a3a3a3 !important; }
    .email-line { border-color: #333333 !important; }
    .email-summary { background-color: #1c1c1c !important; }
    .email-approve { background-color: #ededed !important; border-color: #ededed !important; color: #171717 !important; }
    .email-decline { background-color: #141414 !important; border-color: #753b44 !important; color: #ffb4bc !important; }
  }
`;

const button = {
  display: 'inline-block',
  padding: '13px 19px',
  borderRadius: '8px',
  fontSize: '14px',
  fontWeight: 600,
  lineHeight: '20px',
  textDecoration: 'none',
};
const detailStyle: CSSProperties = {
  color: ink,
  fontSize: '14px',
  lineHeight: '22px',
  margin: '0 0 6px',
  overflowWrap: 'anywhere',
};

function detailRow(label: string, value: string, key: string | number) {
  return h(
    Text,
    { key, className: 'email-ink', style: detailStyle },
    h('span', { className: 'email-muted', style: { color: muted, fontWeight: 600 } }, label + ': '),
    value,
  );
}

/** Responsive reviewer email; action URLs remain distinct in both rendered formats. */
export function ApprovalRequestEmail(props: ApprovalRequestEmailProps) {
  return h(
    Html,
    { lang: 'en' },
    h(
      Head,
      null,
      h('meta', { name: 'color-scheme', content: 'light dark' }),
      h('meta', { name: 'supported-color-schemes', content: 'light dark' }),
      h('style', null, theme),
    ),
    h(Preview, null, props.title),
    h(
      Body,
      { className: 'email-background', style: { fontFamily: font, margin: '0' } },
      h(
        Section,
        { className: 'email-background', style: { backgroundColor: background, padding: '32px 16px' } },
        h(
          Container,
          {
            className: 'email-card',
            style: {
              maxWidth: '560px',
              width: '100%',
              backgroundColor: '#ffffff',
              border: `1px solid ${border}`,
              borderRadius: '16px',
            },
          },
          h(
            Section,
            { className: 'email-line', style: { borderBottom: `1px solid ${border}` } },
            h(
              Text,
              {
                className: 'email-ink',
                style: {
                  color: ink,
                  margin: '0',
                  padding: '18px 24px',
                  fontSize: '13px',
                  fontWeight: 600,
                  lineHeight: '20px',
                },
              },
              'Workflow approvals',
            ),
          ),
          h(
            Section,
            { style: { padding: '24px' } },
            h(
              Heading,
              {
                as: 'h1',
                className: 'email-ink',
                style: {
                  color: ink,
                  fontSize: '28px',
                  lineHeight: '34px',
                  fontWeight: 650,
                  letterSpacing: '-0.9px',
                  margin: '0 0 10px',
                  overflowWrap: 'anywhere',
                },
              },
              props.title,
            ),
            h(
              Text,
              {
                className: 'email-muted',
                style: {
                  color: muted,
                  fontSize: '15px',
                  lineHeight: '24px',
                  margin: '0 0 22px',
                  overflowWrap: 'anywhere',
                },
              },
              props.description,
            ),
            h(
              Section,
              {
                className: 'email-summary email-line',
                style: { backgroundColor: '#fafafa', border: `1px solid ${border}`, borderRadius: '10px' },
              },
              h(
                Section,
                { style: { padding: '14px 16px 8px' } },
                detailRow('Workflow', props.workflowName, 'workflow'),
                ...(props.details ?? []).map((detail, index) => detailRow(detail.label, detail.value, index)),
                props.proposedContent === undefined
                  ? null
                  : h(
                      'pre',
                      {
                        className: 'email-ink email-line',
                        style: {
                          ...detailStyle,
                          fontFamily: font,
                          whiteSpace: 'pre-wrap',
                          wordWrap: 'break-word',
                          borderTop: `1px solid ${border}`,
                          paddingTop: '12px',
                          marginTop: '12px',
                        },
                      },
                      props.proposedContent,
                    ),
              ),
            ),
            h(
              Section,
              { style: { paddingTop: '14px' } },
              detailRow('Expires', `${new Date(props.expiresAt).toISOString()} (UTC)`, 'expires'),
            ),
            h(
              Section,
              { style: { paddingTop: '13px' } },
              h(
                Button,
                {
                  href: props.approveUrl,
                  className: 'email-approve',
                  style: {
                    ...button,
                    backgroundColor: ink,
                    border: `1px solid ${ink}`,
                    color: '#ffffff',
                    margin: '0 8px 4px 0',
                  },
                },
                'Approve',
              ),
              ' ',
              h(
                Button,
                {
                  href: props.declineUrl,
                  className: 'email-decline',
                  style: {
                    ...button,
                    backgroundColor: '#ffffff',
                    border: '1px solid #efc9ce',
                    color: '#a12942',
                    marginBottom: '4px',
                  },
                },
                'Decline',
              ),
            ),
          ),
          h(
            Section,
            { className: 'email-line', style: { borderTop: `1px solid ${border}` } },
            h(
              Text,
              {
                className: 'email-muted',
                style: { color: muted, fontSize: '13px', lineHeight: '20px', margin: '0', padding: '16px 24px' },
              },
              'The workflow is paused until a decision is recorded. These links grant access to this approval. Keep them private.',
            ),
          ),
        ),
      ),
    ),
  );
}

/** Renders once before fingerprinting; the provider receives these exact HTML and text strings. */
export async function renderApprovalEmail(props: ApprovalRequestEmailProps): Promise<{ html: string; text: string }> {
  const element = h(ApprovalRequestEmail, props);
  const html = await render(element);
  const text = await render(element, { plainText: true });
  return { html, text };
}
