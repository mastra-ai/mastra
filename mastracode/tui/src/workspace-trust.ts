import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { matchesKey, ProcessTerminal, SelectList, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { getAppDataDir } from '@mastra/code-sdk/utils/project';
import { renderLogo } from './tui/components/banner.js';
import { MastraTUI } from './tui/prompt-slot.js';
import { getSelectListTheme, theme } from './tui/theme.js';
import { workspacePreview } from './workspace-trust-preview.js';
import type { TrustGroup } from './workspace-trust-preview.js';

function decisionFile(root: string) {
  return join(getAppDataDir(), 'workspace-trust', `${createHash('sha256').update(root).digest('hex')}.json`);
}

export function resetWorkspaceTrust(projectRoot: string) {
  rmSync(decisionFile(realpathSync(projectRoot)), { force: true });
}

function plain(text: string) {
  return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

export class WorkspaceTrustPrompt {
  private choices: SelectList;
  private offset = 0;
  private pageSize = 1;
  private finished = false;

  constructor(
    private root: string,
    private groups: TrustGroup[],
    private rows: () => number,
    private complete: (choice?: boolean) => void,
    private status?: 'Trusted' | 'Not trusted' | 'Not decided',
  ) {
    this.choices = new SelectList(
      [
        { label: status === 'Trusted' ? 'Remove trust' : 'Trust this folder', value: 'confirm' },
        { label: status ? 'Cancel' : "Don't trust (skip these)", value: 'skip' },
      ],
      2,
      getSelectListTheme(),
    );
    this.choices.setSelectedIndex(1);
  }

  invalidate() {
    this.choices.invalidate();
  }

  handleInput(data: string) {
    if (this.finished) return;
    if (matchesKey(data, 'up') || matchesKey(data, 'down')) return this.choices.handleInput(data);
    if (matchesKey(data, 'pageDown')) {
      this.offset += this.pageSize;
      return;
    }
    if (matchesKey(data, 'pageUp')) {
      this.offset = Math.max(0, this.offset - this.pageSize);
      return;
    }
    this.finished = true;
    const confirm = this.choices.getSelectedItem()?.value === 'confirm';
    if (!matchesKey(data, 'enter') || (this.status && !confirm)) return this.complete();
    this.complete(this.status === 'Trusted' ? false : confirm);
  }

  render(width: number) {
    const room = Math.max(1, Math.min(width - 4, 88));
    const { fg, bold } = theme;
    const folder = plain(basename(this.root) || this.root);
    const title =
      bold(fg('text', this.status ? `${this.status}  ·  ` : 'Trust ')) +
      bold(fg('accent', truncateToWidth(folder, Math.max(1, room - 28)))) +
      (this.status ? '' : bold(fg('text', '?')));
    const header = [title, fg('muted', 'This folder can load the following:')];
    const lines =
      room >= 60 && this.rows() >= 20
        ? renderLogo().map(
            (row, i) => row + '   ' + ([fg('dim', 'MASTRA CODE   /   WORKSPACE TRUST'), '', ...header][i] ?? ''),
          )
        : header;
    const details: string[] = [];
    for (const { source, file, items } of this.groups) {
      if (details.length) details.push('');
      details.push(bold(fg('accent', source)) + fg('dim', '  ·  ' + plain(file)));
      for (const item of items) {
        const label = truncateToWidth(plain(item.name), Math.max(1, Math.floor(room / 3)));
        details.push(
          '  ' +
            fg('text', label) +
            fg('dim', '  →  ') +
            fg('muted', truncateToWidth(plain(item.detail), Math.max(1, room - visibleWidth(label) - 7), '…')),
        );
      }
    }
    if (!details.length) details.push(fg('muted', 'No active entries found. Trust also applies to future changes.'));
    this.pageSize = Math.max(1, this.rows() - lines.length - 10);
    this.offset = Math.min(this.offset, Math.max(0, details.length - this.pageSize));
    lines.push('', ...details.slice(this.offset, this.offset + this.pageSize));
    if (details.length > this.pageSize)
      lines.push(fg('dim', `PgUp/PgDn  ${this.offset + 1}–${this.offset + this.pageSize} of ${details.length}`));
    lines.push(
      '',
      fg('dim', '─'.repeat(room)),
      ...this.choices.render(room),
      '',
      fg(
        'muted',
        this.status
          ? 'Changes apply immediately to this session.'
          : 'Enter saves your choice. Run /trust to change it.',
      ),
      fg('dim', this.status ? '↑↓ Select   Enter Confirm   Esc Cancel' : '↑↓ Select   Enter Confirm   Esc Skip once'),
    );
    return lines.map(line => truncateToWidth('  ' + line, width));
  }
}

function showPrompt(root: string, groups: TrustGroup[]): Promise<boolean | undefined> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return Promise.resolve(undefined);
  const terminal = new ProcessTerminal();
  const ui = new MastraTUI(terminal);
  return new Promise(resolve => {
    const close = () => finish();
    function finish(choice?: boolean) {
      process.stdin.off('end', close);
      process.stdin.off('close', close);
      ui.stop();
      resolve(choice);
    }
    const prompt = new WorkspaceTrustPrompt(root, groups, () => terminal.rows, finish);
    ui.addChild(prompt);
    ui.setFocus(prompt);
    process.stdin.once('end', close);
    process.stdin.once('close', close);
    ui.start();
  });
}

export async function askWorkspaceTrust(
  projectRoot: string,
  sources: readonly string[],
  options: { configDir?: string; homeDir?: string; prompt?: typeof showPrompt } = {},
) {
  const root = realpathSync(projectRoot);
  const saved = readWorkspaceTrust(root);
  if (saved !== undefined) return saved;
  const choice = await (options.prompt ?? showPrompt)(
    root,
    workspacePreview({ projectRoot, configDir: options.configDir, homeDir: options.homeDir }, sources),
  );
  if (choice === undefined) return false;
  saveWorkspaceTrust(root, choice);
  return choice;
}

export function readWorkspaceTrust(root: string): boolean | undefined {
  try {
    const saved = JSON.parse(readFileSync(decisionFile(root), 'utf8'));
    if (saved?.root === root && typeof saved.trusted === 'boolean') return saved.trusted;
  } catch {
    // Missing or unreadable choices require a new decision.
  }
  return undefined;
}

export function saveWorkspaceTrust(root: string, choice: boolean) {
  const file = decisionFile(root);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ root, trusted: choice }), { mode: 0o600 });
  } catch {
    process.stderr.write('Could not save workspace trust. This choice applies only to this session.\n');
  }
}
