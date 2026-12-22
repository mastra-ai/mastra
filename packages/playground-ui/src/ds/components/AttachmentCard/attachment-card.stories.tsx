import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import { AttachmentCard } from './attachment-card';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconImages1 } from '@/ds/icons/central/IconImages1';
import { IconTable } from '@/ds/icons/central/IconTable';

const landscape = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#182c25"/><circle cx="240" cy="60" r="28" fill="#f3d89c"/><path d="M0 200 120 50 240 200M120 200 230 100 320 200" fill="#a3e8c0"/></svg>',
)}`;

const meta = {
  title: 'Design System/Elements/AttachmentCard',
  component: AttachmentCard,
  args: {
    name: 'ledger-november.xlsx',
    typeLabel: 'XLSX',
    icon: <IconTable className="size-5" />,
  },
  argTypes: { icon: { control: false }, preview: { control: false }, buttonRef: { control: false } },
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'A file sent with a message. It opens a preview, links to the file, or only names it, depending on what the browser can show. See [Sent attachments](?path=/docs/ai-attachments-sent--docs) for how messages use it.',
      },
    },
  },
} satisfies Meta<typeof AttachmentCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The file's data didn't come with the message, so there is nothing to open. */
export const NameOnly: Story = {};

/** A file the browser can't show links to where it is stored. */
export const Link: Story = {
  args: { href: 'https://example.com/ledger-november.xlsx' },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('link', { name: 'Open ledger-november.xlsx' })).toHaveAttribute(
      'target',
      '_blank',
    );
  },
};

/** A PDF or text file opens in a dialog. */
export const OpensPreview: Story = {
  args: { name: 'export-spec.pdf', typeLabel: 'PDF', icon: <IconFileText className="size-5" />, onClick: fn() },
  play: async ({ args, canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Preview export-spec.pdf' }));
    await expect(args.onClick).toHaveBeenCalledOnce();
  },
};

export const Image: Story = {
  args: {
    name: 'landscape.svg',
    typeLabel: 'SVG',
    icon: <IconImages1 className="size-icon-lg" />,
    preview: <img src={landscape} alt="landscape.svg" className="size-full object-cover" />,
    onClick: fn(),
  },
};

/** Long names are cut short; the full name shows on hover. */
export const LongName: Story = {
  args: { name: 'ledger-export-november-2026-with-quoted-values-and-totals.xlsx' },
};
