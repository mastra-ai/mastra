import type { IconAppearance, StoredIcon } from '@internal/icons';
import { describe, expectTypeOf, it } from 'vitest';

import { defineBoard } from './define-board.js';
import type { BoardDefinition } from './define-board.js';

describe("defineBoard's icon", () => {
  it('autocompletes the icon names the picker draws, so a typo fails the build instead of falling back', () => {
    defineBoard({
      id: 'release',
      name: 'Release',
      icon: { name: 'rocket', hue: 44 },
      initialPhase: 'queued',
      phases: {
        queued: { name: 'Queued', kind: 'resting', icon: { name: 'inbox' }, nextPhases: ['shipped'] },
        shipped: { name: 'Shipped', kind: 'terminal', icon: { name: 'circle-check', hue: 154 } },
      },
    });

    defineBoard({
      id: 'release',
      name: 'Release',
      // @ts-expect-error a name the icon catalog does not have
      icon: { name: 'rokcet', hue: 44 },
      initialPhase: 'queued',
      phases: { queued: { name: 'Queued', kind: 'resting' } },
    });

    defineBoard({
      id: 'release',
      name: 'Release',
      initialPhase: 'queued',
      phases: {
        // @ts-expect-error a CSS angle instead of a hue in degrees
        queued: { name: 'Queued', kind: 'resting', icon: { name: 'inbox', hue: '200deg' } },
      },
    });
  });

  it('keeps the known icon on a code board, which fits where any board goes, including a stored one naming an icon a newer UI added', () => {
    const board = defineBoard({
      id: 'release',
      name: 'Release',
      icon: { name: 'rocket', hue: 44 },
      initialPhase: 'queued',
      phases: { queued: { name: 'Queued', kind: 'resting' } },
    });

    expectTypeOf(board.icon).toEqualTypeOf<IconAppearance | undefined>();
    expectTypeOf<BoardDefinition<string, string>['icon']>().toEqualTypeOf<StoredIcon | undefined>();
    expectTypeOf(board).toMatchTypeOf<BoardDefinition<'release', 'queued'>>();
  });
});
