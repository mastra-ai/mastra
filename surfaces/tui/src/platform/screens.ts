import { Container, Spacer, visibleWidth } from '@earendil-works/pi-tui';
import type { Component } from '@earendil-works/pi-tui';

import { FilterList } from '../components/filter-list';
import { theme } from '../theme';
import { LOGO } from './logo';

/** Lines centered in the available width. */
export class Center implements Component {
  constructor(private lines: string[]) {}
  setLines(lines: string[]) {
    this.lines = lines;
  }
  invalidate() {}
  render(width: number) {
    return this.lines.map(line => ' '.repeat(Math.max(0, Math.floor((width - visibleWidth(line)) / 2))) + line);
  }
}

/** Pads `child` so it sits in the vertical middle of the terminal. */
export class VCenter implements Component {
  constructor(
    private readonly child: Component,
    private readonly rows: () => number,
  ) {}
  invalidate() {
    this.child.invalidate();
  }
  render(width: number) {
    const lines = this.child.render(width);
    const top = Math.max(0, Math.floor((this.rows() - lines.length) / 2));
    return [...Array<string>(top).fill(''), ...lines];
  }
}

/** The Mastra logo above the given content, in a centered column. */
export class Frame extends Container {
  constructor(content: (Component | string)[], { hero = false, width = 70 } = {}) {
    super();
    this.width = width;
    this.addChild(new Spacer(1));
    this.addChild(new Center(LOGO.map(row => theme.fg('accent', row))));
    this.addChild(new Spacer(1));
    if (hero) {
      this.addChild(new Center([theme.bold('Welcome to Mastra')]));
      this.addChild(new Spacer(1));
    }
    for (const item of content) {
      this.addChild(typeof item === 'string' ? new Center([item]) : item);
      this.addChild(new Spacer(1));
    }
  }
  private readonly width: number;
  override render(width: number) {
    const inner = Math.min(width, this.width);
    const pad = ' '.repeat(Math.floor((width - inner) / 2));
    return super.render(inner).map(line => pad + line);
  }
}

export interface PickerOption<T> {
  label: string;
  description: string;
  value: T;
}

/** A titled list you can type to filter; `list` takes focus and calls `onSelect` with the chosen option's value. */
export function picker<T>(title: string, options: PickerOption<T>[], onSelect: (value: T) => void, back = false) {
  const list = new FilterList(
    options.map((o, i) => ({ value: String(i), label: o.label, description: o.description })),
  );
  list.onSelect = item => onSelect(options[Number(item.value)]!.value);
  const hint = theme.fg(
    'dim',
    `↑/↓ to browse · type to filter · enter to choose${back ? ' · esc to go back' : ''} · ctrl+c to quit`,
  );
  const search = new Center([]);
  const frame = new Frame([title, list, hint]);
  const render = frame.render.bind(frame);
  frame.render = width => {
    search.setLines(list.query ? [`${theme.fg('dim', '›')} ${list.query}`] : []);
    return render(width);
  };
  frame.children.splice(frame.children.indexOf(list), 0, search);
  return { frame, list };
}
