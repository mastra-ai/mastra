import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { UserFilePartRenderer } from '../messages/renderers/user-file-part-renderer';
import { ChatShell } from '@/ds/components/ChatShell';
import { Message } from '@/ds/components/Message';
import { MessageScrollerItem } from '@/ds/components/MessageScroller';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';

const imageSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160"><rect width="320" height="160" fill="#d8ede3"/><circle cx="160" cy="80" r="48" fill="#326b50"/><path d="m136 80 16 16 32-32" fill="none" stroke="#d8ede3" stroke-width="8"/></svg>';

function AttachmentFocusChat({ factory = false, hiddenPanel = false }: { factory?: boolean; hiddenPanel?: boolean }) {
  return (
    <div className="flex h-dvh flex-col bg-background">
      <ChatShell className="flex-1">
        <ChatShell.Bar>
          <header className="border-b px-4 py-3 text-body">{factory ? 'Factory' : 'Studio'} chat</header>
        </ChatShell.Bar>
        <ChatShell.Stage>
          <ChatShell.Viewport>
            <ChatShell.Content>
              <ChatShell.Column>
                <div className="flex flex-col gap-4 py-4">
                  <Message from="user">Hello there!</Message>
                  <Message from="assistant">Hello! How can I assist you today?</Message>
                  <MessageScrollerItem renderOffscreen={factory}>
                    <Message
                      from="user"
                      attachments={
                        <UserFilePartRenderer
                          part={{
                            type: 'file',
                            mimeType: 'image/svg+xml',
                            data: `data:image/svg+xml,${encodeURIComponent(imageSvg)}`,
                          }}
                        />
                      }
                    >
                      Can you see this image?
                    </Message>
                  </MessageScrollerItem>
                  <Message from="assistant">Yes, I can see the image you uploaded.</Message>
                </div>
              </ChatShell.Column>
            </ChatShell.Content>
            <ChatShell.Dock>
              <ChatShell.Column>
                <textarea
                  aria-label="Message"
                  placeholder="Enter your message"
                  className={`${raisedSurfaceStyle} w-full resize-none rounded-xl p-4 text-body-sm`}
                />
              </ChatShell.Column>
            </ChatShell.Dock>
          </ChatShell.Viewport>
          {hiddenPanel && (
            // Match WorkspaceFilesSurface's closed geometry: fade and shrink inside the stage.
            <div
              aria-hidden
              inert
              className="pointer-events-none absolute top-3 right-3 h-80 max-h-[calc(100%-1.5rem)] w-72 origin-top-right scale-98 opacity-0"
            />
          )}
        </ChatShell.Stage>
      </ChatShell>
    </div>
  );
}

const meta = {
  title: 'AI/Attachments/Focus',
  component: AttachmentFocusChat,
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'An image card’s outer keyboard focus outline must fit inside the message row’s paint containment. These stories use the shared chat layout and each app’s message-row containment setting.',
      },
    },
  },
  play: async ({ canvasElement }) => {
    const preview = within(canvasElement).getByRole('button', { name: 'Preview Image' });
    await userEvent.tab(); // Scroll viewport.
    await userEvent.tab(); // Image attachment.
    await expect(preview).toHaveFocus();
    const style = getComputedStyle(preview);
    await expect(preview.matches(':focus-visible')).toBe(true);
    await expect(style.outlineStyle).toBe('solid');
    await expect(parseFloat(style.outlineWidth)).toBeGreaterThan(0);
    const row = preview.closest('[data-slot="message-scroller-item"]');
    if (!row) throw new Error('Image attachment must render inside a message row');
    const cardBounds = preview.getBoundingClientRect();
    const rowBounds = row.getBoundingClientRect();
    const focusExtent = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    await expect(cardBounds.left - focusExtent).toBeGreaterThanOrEqual(rowBounds.left);
    await expect(cardBounds.right + focusExtent).toBeLessThanOrEqual(rowBounds.right);
    await expect(cardBounds.top - focusExtent).toBeGreaterThanOrEqual(rowBounds.top);
    await expect(cardBounds.bottom + focusExtent).toBeLessThanOrEqual(rowBounds.bottom);
  },
} satisfies Meta<typeof AttachmentFocusChat>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Studio: Story = {};
export const Factory: Story = { args: { factory: true } };

/** Factory's closed files panel stays inside the page and can't be scrolled to. */
export const FactoryHiddenPanel: Story = {
  args: { factory: true, hiddenPanel: true },
  play: async context => {
    await meta.play(context);
    const document = context.canvasElement.ownerDocument;
    const stage = context.canvasElement.querySelector<HTMLDivElement>('[data-slot="message-scroller"]');
    if (!stage) throw new Error('Chat must render inside a stage');
    const panel = stage.querySelector(':scope > [aria-hidden]');
    if (!panel) throw new Error('Factory chat must include its closed files panel');
    const stageBounds = stage.getBoundingClientRect();
    const panelBounds = panel.getBoundingClientRect();
    await expect(panelBounds.left).toBeGreaterThanOrEqual(stageBounds.left);
    await expect(panelBounds.right).toBeLessThanOrEqual(stageBounds.right);
    await expect(panelBounds.top).toBeGreaterThanOrEqual(stageBounds.top);
    await expect(panelBounds.bottom).toBeLessThanOrEqual(stageBounds.bottom);
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth);
    await expect(getComputedStyle(stage).overflow).toBe('visible');
    stage.scrollLeft = 100;
    await expect(stage.scrollLeft).toBe(0);
  },
};
