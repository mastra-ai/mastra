import { describe, expect, it } from 'vitest';
import { Palette } from './palette.js';
import type { PaletteItem } from './palette.js';

const DOWN = '\x1b[B';
const ENTER = '\r';

function list(ids: string[], ran: string[]): PaletteItem[] {
  return ids.map(id => ({ id, label: id, run: () => ran.push(id) }));
}

describe('Palette', () => {
  it('runs the remembered item when an agent loads above it', () => {
    const ran: string[] = [];
    let items = list(['traces', 'fleet', 'agent:support'], ran);
    const palette = new Palette(() => items, 'fleet');
    // An agent that finished loading lands above the remembered item.
    items = list(['agent:billing', 'traces', 'fleet', 'agent:support'], ran);
    palette.handleKey(ENTER);
    expect(ran).toEqual(['fleet']);
  });

  it('keeps a moved selection on its item when the list changes under it', () => {
    const ran: string[] = [];
    let items = list(['traces', 'fleet', 'agent:support'], ran);
    const palette = new Palette(() => items);
    palette.handleKey(DOWN);
    items = list(['agent:billing', 'traces', 'fleet', 'agent:support'], ran);
    palette.handleKey(ENTER);
    expect(ran).toEqual(['fleet']);
  });

  it('starts from the first match again once the filter changes', () => {
    const ran: string[] = [];
    const items = list(['traces', 'fleet', 'agent:support'], ran);
    const palette = new Palette(() => items, 'agent:support');
    palette.handleKey('t');
    palette.handleKey(ENTER);
    expect(ran).toEqual(['traces']);
  });
});
