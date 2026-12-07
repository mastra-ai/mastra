import type { DataPart } from '@mastra/react/ui';
import { useRef, useState } from 'react';
import { parseFactoryImagePart } from '../services/factoryImage';
import { RoutingSwitchPart } from './RoutingSwitchActivity';
import { ImagePreviewDialog } from '@/domains/chat/attachments/attachment-preview-dialog';

/** An image the agent showed with `factory_show_image`, capped in the transcript and full size on click. */
export function FactoryImagePart({ part }: { part: DataPart }) {
  const image = parseFactoryImagePart(part);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (!image) return null;
  return (
    <figure className="my-2">
      <button
        ref={triggerRef}
        type="button"
        aria-label={`Open ${image.filename} full size`}
        onClick={() => setOpen(true)}
        className="cursor-zoom-in"
      >
        <img
          src={image.src}
          alt={image.alt ?? image.filename}
          loading="lazy"
          className="max-h-[480px] max-w-full rounded-md border border-border"
        />
      </button>
      <ImagePreviewDialog src={image.src} open={open} onOpenChange={setOpen} returnFocusRef={triggerRef} />
    </figure>
  );
}

/** The `data-*` parts Factory draws in its transcript: images it was shown, and routing switches. */
export function FactoryDataPart({ part }: { part: DataPart }) {
  return parseFactoryImagePart(part) ? <FactoryImagePart part={part} /> : <RoutingSwitchPart part={part} />;
}
