import type { LucideIcon } from 'lucide-react';

import { IconFileBend } from '@/ds/icons/central/IconFileBend';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconImages1 } from '@/ds/icons/central/IconImages1';
import { IconScript } from '@/ds/icons/central/IconScript';

const FILE_ICONS: Readonly<Record<string, LucideIcon>> = {
  ts: IconScript,
  tsx: IconScript,
  js: IconScript,
  jsx: IconScript,
  json: IconFileText,
  md: IconFileText,
  mdx: IconFileText,
  png: IconImages1,
  jpg: IconImages1,
  jpeg: IconImages1,
  gif: IconImages1,
  svg: IconImages1,
  webp: IconImages1,
};

export function fileIcon(path: string): LucideIcon {
  const extension = path.split('.').pop()?.toLowerCase() ?? '';
  return Object.hasOwn(FILE_ICONS, extension) ? (FILE_ICONS[extension] ?? IconFileBend) : IconFileBend;
}
