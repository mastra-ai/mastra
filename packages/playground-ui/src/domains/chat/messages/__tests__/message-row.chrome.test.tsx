// @vitest-environment jsdom
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { MastraReactProvider } from '@mastra/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageRow } from '../message-row';
import { DatasetSaveProvider } from '@/domains/chat';
import { ToolCallProvider } from '@/domains/chat/context/tool-call-context';
import { server } from '@/test/msw-server';

const BASE_URL = 'http://localhost:4111';

const mcpEmptyHandlers = [
  http.get(`${BASE_URL}/api/mcp/v0/servers`, () => HttpResponse.json({ servers: [], totalCount: 0 })),
];

beforeEach(() => {
  server.use(...mcpEmptyHandlers);
});

afterEach(() => cleanup());

const Providers = ({ children, datasetEnabled }: { children: ReactNode; datasetEnabled?: boolean }) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const inner = (
    <ToolCallProvider
      approveToolcall={() => {}}
      declineToolcall={() => {}}
      approveToolcallGenerate={() => {}}
      declineToolcallGenerate={() => {}}
      approveNetworkToolcall={() => {}}
      declineNetworkToolcall={() => {}}
      isRunning={false}
      toolCallApprovals={{}}
      networkToolCallApprovals={{}}
    >
      {children}
    </ToolCallProvider>
  );
  return (
    <MastraReactProvider baseUrl={BASE_URL}>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          {datasetEnabled ? (
            <DatasetSaveProvider renderPicker={() => null} isListedDataset={() => false} onSaveItem={async () => {}}>
              {inner}
            </DatasetSaveProvider>
          ) : (
            inner
          )}
        </MemoryRouter>
      </QueryClientProvider>
    </MastraReactProvider>
  );
};

const baseMessage = (over: Partial<MastraDBMessage>): MastraDBMessage => ({
  id: 'msg-1',
  role: 'assistant',
  createdAt: new Date(),
  content: { format: 2, parts: [] },
  ...over,
});

describe('MessageRow chrome', () => {
  describe('when a user message contains multiple text parts', () => {
    it('copies the complete text without including footer content', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.assign(navigator, { clipboard: { writeText } });

      render(
        <MessageRow
          message={baseMessage({
            role: 'user',
            content: {
              format: 2,
              parts: [
                { type: 'text', text: 'First paragraph' },
                { type: 'text', text: 'Second paragraph' },
              ],
            },
          })}
          footer={<button>Existing action</button>}
        />,
        { wrapper: Providers },
      );

      fireEvent.click(screen.getByRole('button', { name: 'Copy message' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('First paragraph\nSecond paragraph'));
      expect(screen.getByRole('button', { name: 'Existing action' })).toBeTruthy();
    });
  });

  describe('when a user message contains text and an attachment', () => {
    it('places attachments outside the bubble and copies only text parts', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.assign(navigator, { clipboard: { writeText } });

      render(
        <MessageRow
          message={baseMessage({
            role: 'user',
            content: {
              format: 2,
              parts: [
                { type: 'text', text: 'Please review this file.' },
                { type: 'file', mimeType: 'text/plain', data: 'data:text/plain;base64,aGVsbG8=' },
                { type: 'text', text: 'Keep the formatting.' },
              ],
            },
          })}
        />,
        { wrapper: Providers },
      );

      const attachments = screen.getByRole('group', { name: 'Sent attachments' });
      const bubble = screen.getByText('Please review this file.').closest('[data-slot="message-content"]');
      expect(bubble).not.toBeNull();
      if (!bubble) throw new Error('Expected a text bubble');
      expect(bubble.contains(attachments)).toBe(false);
      expect(attachments.compareDocumentPosition(bubble)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      fireEvent.click(screen.getByRole('button', { name: 'Copy message' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('Please review this file.\nKeep the formatting.'));
    });
  });

  describe('when a read-only user message has a footer action', () => {
    it('keeps the footer action operable alongside Copy', () => {
      const onHighlight = vi.fn();
      render(
        <MessageRow
          message={baseMessage({
            role: 'user',
            content: { format: 2, parts: [{ type: 'text', text: 'Trace input' }] },
          })}
          readOnly
          footer={<button onClick={onHighlight}>Highlight spans</button>}
        />,
        { wrapper: Providers },
      );

      fireEvent.click(screen.getByRole('button', { name: 'Highlight spans' }));
      expect(onHighlight).toHaveBeenCalledOnce();
      expect(screen.getByRole('button', { name: 'Copy message' })).toBeTruthy();
    });
  });

  describe('when a user message has no non-whitespace text', () => {
    it.each(['', '  \n  '])('does not offer to copy empty text (%j)', text => {
      render(
        <MessageRow
          message={baseMessage({
            role: 'user',
            content: { format: 2, parts: [{ type: 'text', text }] },
          })}
        />,
        { wrapper: Providers },
      );

      expect(screen.queryByRole('button', { name: 'Copy message' })).toBeNull();
    });
  });

  describe('when a user message contains only an attachment', () => {
    it('shows the attachment without an empty bubble or a text copy action', () => {
      render(
        <MessageRow
          message={baseMessage({
            role: 'user',
            content: {
              format: 2,
              parts: [{ type: 'file', mimeType: 'text/plain', data: 'data:text/plain;base64,aGVsbG8=' }],
            },
          })}
        />,
        { wrapper: Providers },
      );

      const attachments = screen.getByRole('group', { name: 'Sent attachments' });
      expect(attachments.closest('[data-slot="message"]')?.querySelector('[data-slot="message-content"]')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Copy message' })).toBeNull();
    });
  });

  describe('when an assistant message has model metadata and a trace action', () => {
    it('keeps model details and the trace action beside the copy control', () => {
      const onHighlight = vi.fn();
      render(
        <MessageRow
          message={baseMessage({
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'A completed reply' }],
              metadata: { custom: { modelMetadata: { modelProvider: 'openai', modelId: 'gpt-5-mini' } } },
            },
          })}
          hasModelList
          readOnly
          footer={<button onClick={onHighlight}>Highlight spans</button>}
        />,
        { wrapper: Providers },
      );

      expect(screen.getByText('openai/gpt-5-mini')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Highlight spans' }));
      expect(onHighlight).toHaveBeenCalledOnce();
      expect(screen.getByRole('button', { name: 'Copy message' })).toBeTruthy();
    });
  });

  it('shows a copy action on an assistant text message and copies the text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(
      <MessageRow
        message={baseMessage({
          role: 'assistant',
          content: { format: 2, parts: [{ type: 'text', text: 'copy me please' }] },
        })}
      />,
      { wrapper: Providers },
    );

    const copyButton = screen.getByRole('button', { name: /copy/i });
    fireEvent.click(copyButton);
    expect(writeText).toHaveBeenCalledWith('copy me please');
    await screen.findByRole('button', { name: 'Copied!' });
  });

  it('falls back when the browser blocks async clipboard writes', async () => {
    const writeText = vi.fn().mockRejectedValue(new DOMException('Write permission denied', 'NotAllowedError'));
    const execCommand = vi.fn(() => true);
    Object.assign(navigator, { clipboard: { writeText } });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });

    render(
      <MessageRow
        message={baseMessage({
          role: 'assistant',
          content: { format: 2, parts: [{ type: 'text', text: 'fallback copy text' }] },
        })}
      />,
      { wrapper: Providers },
    );

    const copyButton = screen.getByRole('button', { name: /copy/i });
    fireEvent.click(copyButton);

    expect(writeText).toHaveBeenCalledWith('fallback copy text');
    await waitFor(() => expect(execCommand).toHaveBeenCalledWith('copy'));
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('shows a read-aloud action that calls onReadAloud with the message text', () => {
    const onReadAloud = vi.fn();
    render(
      <MessageRow
        message={baseMessage({
          role: 'assistant',
          content: { format: 2, parts: [{ type: 'text', text: 'speak this' }] },
        })}
        onReadAloud={onReadAloud}
      />,
      { wrapper: Providers },
    );

    const readButton = screen.getByRole('button', { name: /read aloud/i });
    fireEvent.click(readButton);
    expect(onReadAloud).toHaveBeenCalledWith('speak this');
  });

  it('shows a stop action while speaking and calls onStopSpeaking', () => {
    const onStopSpeaking = vi.fn();
    render(
      <MessageRow
        message={baseMessage({
          role: 'assistant',
          content: { format: 2, parts: [{ type: 'text', text: 'speaking now' }] },
        })}
        isSpeaking
        onStopSpeaking={onStopSpeaking}
      />,
      { wrapper: Providers },
    );

    const stopButton = screen.getByRole('button', { name: /stop/i });
    fireEvent.click(stopButton);
    expect(onStopSpeaking).toHaveBeenCalled();
  });

  it('does not show the action bar when the assistant message has no visible text', () => {
    render(
      <MessageRow
        message={baseMessage({
          role: 'assistant',
          content: {
            format: 2,
            metadata: { mode: 'stream' },
            parts: [
              {
                type: 'tool-invocation',
                toolInvocation: { toolName: 'genericTool', toolCallId: 'c1', state: 'result', args: {}, result: {} },
              },
            ],
          },
        })}
      />,
      { wrapper: Providers },
    );

    expect(screen.queryByRole('button', { name: /copy/i })).toBeNull();
  });

  describe('when a stored signal row draws as a badge', () => {
    it.each(['state', 'reactive', 'notification'])('shows the %s badge without message actions', type => {
      render(
        <MessageRow
          message={baseMessage({
            role: 'signal',
            content: {
              format: 2,
              parts: [{ type: 'text', text: 'UTC: Wednesday, 3:35 PM' }],
              metadata: { signal: { type, tagName: 'current-time' } },
            },
          })}
          onReadAloud={() => {}}
        />,
        { wrapper: Providers },
      );

      expect(screen.getByText(/UTC: Wednesday, 3:35 PM/)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Copy message' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Read aloud' })).toBeNull();
    });
  });

  it('renders the dataset save action on user messages when dataset save is enabled', () => {
    render(
      <MessageRow
        message={baseMessage({
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'save me to a dataset' }] },
        })}
      />,
      { wrapper: ({ children }) => <Providers datasetEnabled>{children}</Providers> },
    );

    expect(screen.getByRole('button', { name: /save to dataset/i })).toBeTruthy();
  });

  it('does not render the dataset save action when dataset save is disabled', () => {
    render(
      <MessageRow
        message={baseMessage({
          role: 'user',
          content: { format: 2, parts: [{ type: 'text', text: 'no dataset here' }] },
        })}
      />,
      { wrapper: Providers },
    );

    expect(screen.queryByRole('button', { name: /save to dataset/i })).toBeNull();
  });

  it('renders a system-reminder badge for user system-reminder text', () => {
    render(
      <MessageRow
        message={baseMessage({
          role: 'user',
          content: {
            format: 2,
            parts: [{ type: 'text', text: '<system-reminder>path/to/file.ts updated</system-reminder>' }],
          },
        })}
      />,
      { wrapper: Providers },
    );

    expect(screen.getAllByText('System reminder').length).toBeGreaterThan(0);
  });

  it('renders an image attachment preview for user image parts', () => {
    render(
      <MessageRow
        message={baseMessage({
          role: 'user',
          content: {
            format: 2,
            parts: [{ type: 'file', mimeType: 'image/png', data: 'https://example.com/cat.png' }],
          },
        })}
      />,
      { wrapper: Providers },
    );

    expect(document.querySelector('img')).toBeTruthy();
  });

  it('marks the user message as pending when a part carries pending status', () => {
    const pendingPart = { type: 'text' as const, text: 'optimistic', metadata: { status: 'pending' } };
    const { container } = render(
      <MessageRow
        message={baseMessage({
          role: 'user',
          content: {
            format: 2,
            parts: [pendingPart],
          },
        })}
      />,
      { wrapper: Providers },
    );

    expect(container.querySelector('[data-message-pending="true"]')).toBeTruthy();
  });
});
