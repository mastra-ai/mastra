import type { IconAppearance, StoredIcon } from '@internal/icons';
import { describe, expectTypeOf, it } from 'vitest';

import { defineBoard } from './define-board.js';
import type { BoardDefinition } from './define-board.js';

describe("defineBoard's icon", () => {
  it('autocompletes the names and colors the picker draws, so a typo fails the build instead of falling back', () => {
    defineBoard({
      id: 'release',
      name: 'Release',
      icon: { name: 'rocket', color: 'orange' },
      initialPhase: 'queued',
      phases: {
        queued: { name: 'Queued', kind: 'resting', icon: { name: 'inbox', color: 'neutral' }, nextPhases: ['shipped'] },
        shipped: { name: 'Shipped', kind: 'terminal', icon: { name: 'circle-check', color: 'green' } },
      },
    });

    defineBoard({
      id: 'release',
      name: 'Release',
      // @ts-expect-error a name the icon catalog does not have
      icon: { name: 'rokcet', color: 'orange' },
      initialPhase: 'queued',
      phases: { queued: { name: 'Queued', kind: 'resting' } },
    });

    defineBoard({
      id: 'release',
      name: 'Release',
      initialPhase: 'queued',
      phases: {
        // @ts-expect-error a CSS color instead of one of the picker's hues
        queued: { name: 'Queued', kind: 'resting', icon: { name: 'inbox', color: '#ff8800' } },
      },
    });
  });

  it('keeps the known icon on a code board, which fits where any board goes, including a stored one naming an icon a newer UI added', () => {
    const board = defineBoard({
      id: 'release',
      name: 'Release',
      icon: { name: 'rocket', color: 'orange' },
      initialPhase: 'queued',
      phases: { queued: { name: 'Queued', kind: 'resting' } },
    });

    expectTypeOf(board.icon).toEqualTypeOf<IconAppearance | undefined>();
    expectTypeOf<BoardDefinition<string, string>['icon']>().toEqualTypeOf<StoredIcon | undefined>();
    expectTypeOf(board).toMatchTypeOf<BoardDefinition<'release', 'queued'>>();
  });
});
