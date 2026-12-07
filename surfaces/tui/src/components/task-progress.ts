import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import type { Component } from '@earendil-works/pi-tui';
import type { TaskItem } from '@mastra/surface-engine';
import chalk from 'chalk';
import { theme } from '../theme';

/** The agent's task list above the prompt, as in Mastra Code; hidden when empty or all done. */
export class TaskProgressComponent implements Component {
  tasks: TaskItem[] = [];

  invalidate() {}

  render(width: number): string[] {
    const total = this.tasks.length;
    const completed = this.tasks.filter(t => t.status === 'completed').length;
    if (!total || completed === total) return [];

    const prefix = '  ' + theme.fg('muted', `${completed}/${total}`);
    const indent = ' '.repeat(visibleWidth(prefix));
    const maxWidth = Math.max(20, width);
    const lines = ['', prefix];
    for (const task of this.tasks) {
      const item = formatTask(task);
      const current = lines[lines.length - 1]!;
      if (visibleWidth(current) + 2 + visibleWidth(item) <= maxWidth) {
        lines[lines.length - 1] = `${current}  ${item}`;
      } else {
        lines.push(`${indent}  ${truncateToWidth(item, maxWidth - visibleWidth(indent) - 2)}`);
      }
    }
    return lines;
  }
}

function formatTask(task: TaskItem): string {
  switch (task.status) {
    case 'completed':
      return `${theme.fg('dim', '✓')} ${chalk.strikethrough(theme.fg('dim', task.content))}`;
    case 'in_progress':
      return `${theme.fg('warning', '▶')} ${theme.bold(theme.fg('warning', task.activeForm))}`;
    case 'pending':
      return `${theme.fg('dim', '○')} ${theme.fg('muted', task.content)}`;
  }
}
