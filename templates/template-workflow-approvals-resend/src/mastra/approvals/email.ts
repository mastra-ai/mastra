import { createElement as h } from 'react';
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

/** Responsive reviewer email; action URLs remain distinct in both rendered formats. */
export function ApprovalRequestEmail(props: ApprovalRequestEmailProps) {
  const button = {
    display: 'inline-block',
    padding: '12px 20px',
    borderRadius: '6px',
    color: '#ffffff',
    marginRight: '12px',
  };
  return h(
    Html,
    { lang: 'en' },
    h(Head),
    h(Preview, null, props.title),
    h(
      Body,
      { style: { backgroundColor: '#f4f5f7', fontFamily: 'Arial, sans-serif', color: '#17202a', margin: '0' } },
      h(
        Container,
        { style: { maxWidth: '600px', width: '100%', padding: '24px', backgroundColor: '#ffffff' } },
        h(Heading, { as: 'h1', style: { fontSize: '24px', lineHeight: '32px' } }, props.title),
        h(Text, null, props.description),
        h(Text, null, `Workflow: ${props.workflowName}`),
        ...(props.details ?? []).map((detail, index) => h(Text, { key: index }, `${detail.label}: ${detail.value}`)),
        ...(props.proposedContent === undefined
          ? []
          : [
              h(
                'pre',
                { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontFamily: 'Arial, sans-serif' } },
                props.proposedContent,
              ),
            ]),
        h(Text, null, `Expires: ${new Date(props.expiresAt).toISOString()} (UTC)`),
        h(
          Section,
          { style: { padding: '16px 0' } },
          h(Button, { href: props.approveUrl, style: { ...button, backgroundColor: '#176b42' } }, 'Approve'),
          h(Button, { href: props.declineUrl, style: { ...button, backgroundColor: '#a13232' } }, 'Decline'),
        ),
        h(
          Text,
          { style: { fontSize: '13px', color: '#59636e' } },
          'The workflow is paused until a decision is recorded. These links grant access to this approval. Keep them private.',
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
