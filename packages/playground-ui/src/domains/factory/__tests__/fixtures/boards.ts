import type { InstalledBoardInfo } from '@mastra/client-js';

/** Catalog boards as the nav reads them: Work has no icon, so the catalog leaves the key out. */
export const boards: Pick<InstalledBoardInfo, 'id' | 'title' | 'icon'>[] = [
  { id: 'work', title: 'Work' },
  { id: 'bugs', title: 'Bugs', icon: { name: 'bug', hue: 24 } },
];
