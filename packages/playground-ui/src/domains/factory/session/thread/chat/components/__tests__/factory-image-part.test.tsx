// @vitest-environment jsdom
import type { MastraDBMessage } from '@mastra/core/agent-controller';
import { ACCOUNT_SWITCH_PART_TYPE } from '@mastra/core/llm/reasoning';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { FACTORY_IMAGE_PART_TYPE, drawsFactoryDataPart, parseFactoryImagePart } from '../../services/factoryImage';
import { FactoryDataPart } from '../FactoryDataPart';
import { TranscriptSlotsProvider } from '@/domains/chat/transcript/components/slots';
import { TranscriptEntries } from '@/domains/chat/transcript/components/transcript-entries';

afterEach(cleanup);

const noop = () => {};

// A 1x1 PNG.
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function drawReply(parts: MastraDBMessage['content']['parts']) {
  return render(
    <TranscriptSlotsProvider slots={{ DataPart: { draws: drawsFactoryDataPart, Component: FactoryDataPart } }}>
      <TranscriptEntries
        entries={[
          {
            kind: 'message',
            id: 'assistant-1',
            message: {
              id: 'assistant-1',
              role: 'assistant',
              createdAt: new Date('2026-12-07T10:00:00.000Z'),
              content: { format: 2, parts },
            },
          },
        ]}
        onApprove={noop}
        onRespond={noop}
      />
    </TranscriptSlotsProvider>,
  );
}

describe('an image the agent showed with factory_show_image', () => {
  it('draws inline in the reply and opens full size on click', async () => {
    const user = userEvent.setup();
    drawReply([
      { type: 'text', text: 'Here is the page.' },
      {
        type: FACTORY_IMAGE_PART_TYPE,
        data: { filename: 'screenshot.png', mediaType: 'image/png', data: PNG_BASE64, alt: 'The sandbox page' },
      },
    ]);

    const image = screen.getByRole('img', { name: 'The sandbox page' });
    expect(image.getAttribute('src')).toBe(`data:image/png;base64,${PNG_BASE64}`);
    expect(screen.getByText('Here is the page.')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Open screenshot.png full size' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('still draws account switches next to it', () => {
    drawReply([
      {
        type: ACCOUNT_SWITCH_PART_TYPE,
        data: {
          provider: 'anthropic',
          from: { id: 'a', label: 'Work' },
          to: { id: 'b', label: 'Personal' },
          reason: 'rate-limit',
          at: '2026-12-07T10:00:00.000Z',
        },
      },
      {
        type: FACTORY_IMAGE_PART_TYPE,
        data: { filename: 'chart.png', mediaType: 'image/png', data: PNG_BASE64 },
      },
    ]);

    expect(screen.getByRole('img', { name: 'chart.png' })).toBeTruthy();
    expect(screen.getByText(/Personal/)).toBeTruthy();
  });

  it('draws nothing for a part that is not a supported image', () => {
    drawReply([
      { type: 'text', text: 'Reply' },
      { type: FACTORY_IMAGE_PART_TYPE, data: { filename: 'x.svg', mediaType: 'image/svg+xml', data: PNG_BASE64 } },
    ]);

    expect(screen.queryByRole('img')).toBeNull();
  });
});

describe('parseFactoryImagePart', () => {
  it('checks the same part data once and reuses the result', () => {
    const part = {
      type: FACTORY_IMAGE_PART_TYPE,
      data: { filename: 'a.png', mediaType: 'image/png', data: PNG_BASE64 },
    };
    const first = parseFactoryImagePart(part);
    expect(first).not.toBeNull();
    expect(parseFactoryImagePart({ ...part })).toBe(first);
  });
  it.each([
    ['another part type', { type: 'data-other', data: { mediaType: 'image/png', data: PNG_BASE64 } }],
    ['missing data', { type: FACTORY_IMAGE_PART_TYPE }],
    ['an unsupported type', { type: FACTORY_IMAGE_PART_TYPE, data: { mediaType: 'text/html', data: PNG_BASE64 } }],
    ['data that is not base64', { type: FACTORY_IMAGE_PART_TYPE, data: { mediaType: 'image/png', data: '"><b>' } }],
  ])('rejects %s', (_, part) => {
    expect(parseFactoryImagePart(part)).toBeNull();
  });
});
